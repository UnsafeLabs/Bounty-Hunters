import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";

import { it, assert } from "@effect/vitest";

import * as AcpAuth from "./auth.ts";
import * as AcpError from "./errors.ts";

const unauthorized = () =>
  new AcpError.AcpRequestError({ code: 401, errorMessage: "Unauthorized" });

const failureMessage = (exit: Exit.Exit<unknown, AcpError.AcpError>) => {
  assert.equal(exit._tag, "Failure");
  return Cause.pretty((exit as Exit.Failure<unknown, AcpError.AcpError>).cause);
};

const makeTestAuth = (
  overrides: {
    readonly reauthenticate?: (
      refreshToken: string | undefined,
    ) => Effect.Effect<AcpAuth.AcpTokenPair | undefined, AcpError.AcpError>;
    readonly openSession?: () => Effect.Effect<string, AcpError.AcpError>;
  } = {},
) =>
  Effect.gen(function* () {
    const events = yield* Ref.make<Array<string>>([]);
    const reauthTokens = yield* Ref.make<Array<string | undefined>>([]);
    const scope = yield* Scope.make();
    const auth = yield* AcpAuth.makeSessionAuth({
      onSessionExpired: (sessionId) =>
        Ref.update(events, (current) => [...current, `expired:${sessionId}`]),
      releaseSession: (sessionId) =>
        Ref.update(events, (current) => [...current, `release:${sessionId}`]),
      reauthenticate: (refreshToken) =>
        Ref.update(reauthTokens, (current) => [...current, refreshToken]).pipe(
          Effect.andThen(
            overrides.reauthenticate !== undefined
              ? overrides.reauthenticate(refreshToken)
              : Effect.succeed({ accessToken: "access-2", refreshToken: "refresh-2" }),
          ),
        ),
      openSession: () =>
        Ref.update(events, (current) => [...current, "open"]).pipe(
          Effect.andThen(
            overrides.openSession !== undefined
              ? overrides.openSession()
              : Effect.succeed("session-2"),
          ),
        ),
    }).pipe(Effect.provideService(Scope.Scope, scope));
    return { auth, events, reauthTokens, scope };
  });

it.effect("re-authenticates and replays the request on a 401 response", () =>
  Effect.gen(function* () {
    const { auth, events, reauthTokens, scope } = yield* makeTestAuth();
    yield* auth.setTokens({ accessToken: "access-1", refreshToken: "refresh-1" });
    yield* auth.setSession("session-1");

    let attempts = 0;
    const result = yield* auth.run((sessionId) => {
      attempts++;
      if (attempts === 1) {
        return Effect.fail(unauthorized());
      }
      return Effect.succeed(`prompted:${sessionId}`);
    });

    assert.equal(result, "prompted:session-2");
    assert.equal(attempts, 2);
    assert.deepEqual(yield* Ref.get(events), ["expired:session-1", "release:session-1", "open"]);
    // The stored refresh token is passed to the re-authentication handler.
    assert.deepEqual(yield* Ref.get(reauthTokens), ["refresh-1"]);
    assert.equal(yield* auth.accessToken, "access-2");
    assert.equal(yield* auth.refreshToken, "refresh-2");
    assert.equal(yield* auth.sessionId, "session-2");
    yield* Scope.close(scope, Exit.void);
  }),
);

it.effect("detects the auth_required protocol code as an expired session", () =>
  Effect.gen(function* () {
    const { auth, events, scope } = yield* makeTestAuth();
    yield* auth.setSession("session-1");

    let attempts = 0;
    const result = yield* auth.run(() => {
      attempts++;
      return attempts === 1
        ? Effect.fail(
            new AcpError.AcpRequestError({
              code: AcpAuth.AUTH_REQUIRED_ERROR_CODE,
              errorMessage: "auth required",
            }),
          )
        : Effect.succeed("replayed");
    });

    assert.equal(result, "replayed");
    assert.equal(attempts, 2);
    assert.deepEqual(yield* Ref.get(events), ["expired:session-1", "release:session-1", "open"]);
    yield* Scope.close(scope, Exit.void);
  }),
);

it.effect("retries re-authentication exactly once before propagating the error", () =>
  Effect.gen(function* () {
    const { auth, events, reauthTokens, scope } = yield* makeTestAuth({
      reauthenticate: () => Effect.fail(AcpError.AcpRequestError.authRequired("agent unavailable")),
    });
    yield* auth.setSession("session-1");

    const exit = yield* Effect.exit(auth.run(() => Effect.fail(unauthorized())));

    const rendered = failureMessage(exit);
    assert.include(rendered, "agent unavailable");
    assert.include(rendered, "AcpRequestError");
    // Initial attempt plus exactly one retry before the error propagates.
    assert.deepEqual(yield* Ref.get(reauthTokens), [undefined, undefined]);
    assert.deepEqual(yield* Ref.get(events), ["expired:session-1", "release:session-1"]);
    assert.equal(yield* auth.sessionId, "session-1");
    yield* Scope.close(scope, Exit.void);
  }),
);

it.effect("queues concurrent requests and replays them after the new session is established", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const { auth, scope } = yield* makeTestAuth({
      reauthenticate: () =>
        Deferred.await(gate).pipe(
          Effect.as({ accessToken: "access-2", refreshToken: "refresh-2" }),
        ),
    });
    yield* auth.setSession("session-1");

    const first = yield* auth
      .run((sessionId) =>
        sessionId === "session-1"
          ? Effect.fail(unauthorized())
          : Effect.succeed(`first:${sessionId}`),
      )
      .pipe(Effect.forkIn(scope));
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    // Arrives while re-authentication is in flight and must be queued.
    const second = yield* auth
      .run((sessionId) => Effect.succeed(`second:${sessionId}`))
      .pipe(Effect.forkIn(scope));
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;

    yield* Deferred.succeed(gate, undefined);

    assert.equal(yield* Fiber.join(first), "first:session-2");
    assert.equal(yield* Fiber.join(second), "second:session-2");
    yield* Scope.close(scope, Exit.void);
  }),
);

it.effect("fails queued requests with AcpAuthenticationError when re-authentication fails", () =>
  Effect.gen(function* () {
    // Holds the leader inside the in-flight re-authentication while the
    // second request arrives, so it has to queue.
    const latch = yield* Deferred.make<void>();
    const { auth, scope } = yield* makeTestAuth({
      reauthenticate: () =>
        Deferred.await(latch).pipe(
          Effect.andThen(Effect.fail(AcpError.AcpRequestError.authRequired("agent unavailable"))),
        ),
    });
    yield* auth.setSession("session-1");

    const first = yield* auth.run(() => Effect.fail(unauthorized())).pipe(Effect.forkIn(scope));
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    const second = yield* auth.run(() => Effect.succeed("second")).pipe(Effect.forkIn(scope));
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;

    yield* Deferred.succeed(latch, undefined);

    const firstRendered = failureMessage(yield* Effect.exit(Fiber.join(first)));
    const secondRendered = failureMessage(yield* Effect.exit(Fiber.join(second)));

    assert.include(firstRendered, "agent unavailable");
    assert.include(secondRendered, "AcpAuthenticationError");
    yield* Scope.close(scope, Exit.void);
  }),
);

it.effect("releases the replacement session when the enclosing scope closes", () =>
  Effect.gen(function* () {
    const { auth, events, scope } = yield* makeTestAuth();
    yield* auth.setTokens({ accessToken: "access-1", refreshToken: "refresh-1" });
    yield* auth.setSession("session-1");

    yield* auth.run((sessionId) =>
      sessionId === "session-1" ? Effect.fail(unauthorized()) : Effect.succeed("ok"),
    );

    // onSessionExpired fires before the old session is released and the new
    // one is opened (Effect.acquireRelease cleanup happens on acquisition).
    assert.deepEqual(yield* Ref.get(events), ["expired:session-1", "release:session-1", "open"]);

    yield* Scope.close(scope, Exit.void);
    assert.deepEqual(yield* Ref.get(events), [
      "expired:session-1",
      "release:session-1",
      "open",
      "release:session-2",
    ]);
  }),
);

it.effect("propagates non-authentication errors without re-authenticating", () =>
  Effect.gen(function* () {
    const { auth, events, reauthTokens, scope } = yield* makeTestAuth();
    yield* auth.setSession("session-1");

    const exit = yield* Effect.exit(
      auth.run(() => Effect.fail(AcpError.AcpRequestError.internalError("boom"))),
    );

    assert.include(failureMessage(exit), "boom");
    assert.deepEqual(yield* Ref.get(reauthTokens), []);
    assert.deepEqual(yield* Ref.get(events), []);
    yield* Scope.close(scope, Exit.void);
  }),
);

it.effect("detects 401 and auth_required codes as unauthorized", () =>
  Effect.sync(() => {
    assert.isTrue(
      AcpAuth.isUnauthorizedError(
        new AcpError.AcpRequestError({ code: 401, errorMessage: "unauthorized" }),
      ),
    );
    assert.isTrue(
      AcpAuth.isUnauthorizedError(
        new AcpError.AcpRequestError({ code: -32000, errorMessage: "auth required" }),
      ),
    );
    assert.isFalse(
      AcpAuth.isUnauthorizedError(AcpError.AcpRequestError.internalError("internal error")),
    );
    assert.isFalse(
      AcpAuth.isUnauthorizedError(
        new AcpError.AcpTransportError({ detail: "transport failure", cause: "boom" }),
      ),
    );
  }),
);
