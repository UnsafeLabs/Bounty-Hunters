// @effect-diagnostics globalTimers:off
let nextServerRequestId = 10_000;
let pendingSkillsListRequestId: number | string | null = null;
let pendingUserInputRequestId: number | null = null;

const writeMessage = (message: unknown) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const respond = (id: number | string, result: unknown) => {
  writeMessage({ id, result });
};

const respondError = (id: number | string, code: number, message: string) => {
  writeMessage({
    id,
    error: {
      code,
      message,
    },
  });
};

const sendRequest = (method: string, params: unknown) => {
  const id = nextServerRequestId++;
  writeMessage({ id, method, params });
  return id;
};

const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

const later = (fn: () => void, ms: number) => {
  const timer = setTimeout(() => {
    pendingTimers.delete(timer);
    fn();
  }, ms);
  pendingTimers.add(timer);
};

const clearTimers = () => {
  for (const timer of pendingTimers) {
    clearTimeout(timer);
  }
  pendingTimers.clear();
};

const turnIdFor = (threadId: string) => `turn-${threadId}`;

const emitTurnCompleted = (
  threadId: string,
  turnId: string,
  status: "completed" | "failed" | "interrupted",
  text: string,
) => {
  writeMessage({
    method: "turn/completed",
    params: {
      threadId,
      turn: {
        id: turnId,
        items: text.length === 0 ? [] : [{ id: `item-${turnId}`, text, type: "agentMessage" }],
        status,
        ...(status === "failed" ? { error: { message: "mock turn failure" } } : {}),
      },
    },
  });
};

const runStreamingTurn = (threadId: string, turnId: string, directive: string) => {
  const [mode, ...rest] = directive.split(":");
  const text = rest.join(":") || "streamed response";
  const chunks = text.match(/\S+\s*/g) ?? [text];

  if (mode === "fail") {
    later(() => {
      writeMessage({
        method: "item/agentMessage/delta",
        params: { delta: "partial", itemId: `item-${turnId}`, threadId, turnId },
      });
      emitTurnCompleted(threadId, turnId, "failed", "partial");
    }, 5);
    return;
  }

  if (mode === "stall") {
    later(() => {
      writeMessage({
        method: "item/agentMessage/delta",
        params: { delta: "first", itemId: `item-${turnId}`, threadId, turnId },
      });
    }, 5);
    return;
  }

  const delay = mode === "slow" ? Number(process.env["MOCK_CHUNK_DELAY_MS"] ?? 25) : 0;
  const emit = (index: number) => {
    if (index >= chunks.length) {
      emitTurnCompleted(threadId, turnId, "completed", text);
      return;
    }
    writeMessage({
      method: "item/agentMessage/delta",
      params: {
        delta: chunks[index],
        itemId: `item-${turnId}`,
        threadId,
        turnId,
      },
    });
    later(() => emit(index + 1), delay);
  };
  emit(0);
};

const handleMethod = (message: Record<string, unknown>) => {
  const method = message.method;
  if (typeof method !== "string") {
    return;
  }

  switch (method) {
    case "initialize": {
      respond(message.id as number | string, {
        userAgent: "mock-codex-app-server",
        codexHome: process.cwd(),
        platformFamily: process.platform === "win32" ? "windows" : "unix",
        platformOs: process.platform === "darwin" ? "macos" : process.platform,
      });
      return;
    }
    case "initialized": {
      writeMessage({
        method: "item/agentMessage/delta",
        params: {
          delta: "Mock server is ready.",
          itemId: "item-1",
          threadId: "thread-1",
          turnId: "turn-1",
        },
      });
      return;
    }
    case "turn/start": {
      const params = message.params as Record<string, unknown>;
      const threadId = String(params["threadId"]);
      const input = (params["input"] as Array<{ text?: string }> | undefined) ?? [];
      const directive = input[0]?.text ?? "complete:streamed response";
      const turnId = turnIdFor(threadId);
      if (directive.startsWith("static:")) {
        const text = directive.slice("static:".length);
        respond(message.id as number | string, {
          turn: {
            id: turnId,
            items: [{ id: `item-${turnId}`, text, type: "agentMessage" }],
            status: "completed",
          },
        });
        return;
      }
      respond(message.id as number | string, {
        turn: { id: turnId, items: [], status: "inProgress" },
      });
      runStreamingTurn(threadId, turnId, directive);
      return;
    }
    case "turn/interrupt": {
      const params = message.params as Record<string, unknown>;
      const threadId = String(params["threadId"]);
      const turnId = String(params["turnId"]);
      clearTimers();
      respond(message.id as number | string, {});
      emitTurnCompleted(threadId, turnId, "interrupted", "");
      return;
    }
    case "account/read": {
      respond(message.id as number | string, {
        account: {
          type: "chatgpt",
          email: "mock@example.com",
          planType: "plus",
        },
        requiresOpenaiAuth: false,
      });
      return;
    }
    case "skills/list": {
      pendingSkillsListRequestId = message.id as number | string;
      pendingUserInputRequestId = sendRequest("item/tool/requestUserInput", {
        itemId: "item-approval-1",
        threadId: "thread-1",
        turnId: "turn-1",
        questions: [
          {
            id: "approved",
            header: "Approve",
            question: "Continue with the mock skills request?",
            options: [
              {
                label: "yes",
                description: "Approve the request",
              },
            ],
          },
        ],
      });
      return;
    }
    default: {
      if (message.id !== undefined) {
        respondError(message.id as number | string, -32601, `Unhandled request: ${method}`);
      }
    }
  }
};

const handleResponse = (message: Record<string, unknown>) => {
  if (message.id !== pendingUserInputRequestId) {
    return;
  }

  pendingUserInputRequestId = null;

  respond(pendingSkillsListRequestId!, {
    data: [
      {
        cwd: process.cwd(),
        errors: [],
        skills: [],
      },
    ],
  });
  pendingSkillsListRequestId = null;
};

let remainder = "";

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  remainder += chunk;
  const lines = remainder.split("\n");
  remainder = lines.pop() ?? "";

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const message = JSON.parse(trimmed) as Record<string, unknown>;
    if ("method" in message) {
      handleMethod(message);
      continue;
    }
    if ("id" in message) {
      handleResponse(message);
    }
  }
});

process.stdin.on("end", () => {
  process.exit(0);
});
