import { AuthSessionId, type AuthClientMetadata, type AuthClientSession } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";

import { ServerConfig } from "../../config.ts";
import { AuthSessionRepositoryLive } from "../../persistence/Layers/AuthSessions.ts";
import { AuthSessionRepository } from "../../persistence/Services/AuthSessions.ts";
import { ServerSecretStore } from "../Services/ServerSecretStore.ts";
import {
  SessionCredentialError,
  SessionCredentialService,
  type IssuedSession,
  type SessionCredentialChange,
  type SessionCredentialServiceShape,
  type VerifiedSession,
} from "../Services/SessionCredentialService.ts";
import {
  base64UrlDecodeUtf8,
  base64UrlEncode,
  resolveSessionCookieName,
  signPayload,
  timingSafeEqualBase64Url,
} from "../utils.ts";

const SIGNING_SECRET_NAME = "server-signing-key";
const DEFAULT_SESSION_TTL = Duration.days(30);
const DEFAULT_WEBSOCKET_TOKEN_TTL = Duration.minutes(5);
const ACTIVITY_DEBOUNCE_MS = 300_000; // 5 minutes

const SessionClaims = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("session"),
  sid: AuthSessionId,
  sub: Schema.String,
  role: Schema.Literals(["owner", "client"]),
  method: Schema.Literals(["browser-session-cookie", "bearer-session-token"]),
  iat: Schema.Number,
  exp: Schema.Number,
});
type SessionClaims = typeof SessionClaims.Type;

const WebSocketClaims = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("websocket"),
  sid: AuthSessionId,
  iat: Schema.Number,
  exp: Schema.Number,
});
type WebSocketClaims = typeof WebSocketClaims.Type;

const decodeSessionClaims = Schema.decodeUnknownEffect(Schema.fromJsonString(SessionClaims));
const decodeWebSocketClaims = Schema.decodeUnknownEffect(Schema.fromJsonString(WebSocketClaims));

function createDefaultClientMetadata(): AuthClientMetadata {
  return { deviceType: "unknown" };
}

function toClientMetadata(record: any): AuthClientMetadata {
  return {
    ...record,
    deviceType: record.deviceType ?? "unknown",
  };
}

function toAuthClientSession(input: Omit<AuthClientSession, "current">): AuthClientSession {
  return { ...input, current: false };
}

export const makeSessionCredentialService = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig;
  const secretStore = yield* ServerSecretStore;
  const authSessions = yield* AuthSessionRepository;
  const signingSecret = yield* secretStore.getOrCreateRandom(SIGNING_SECRET_NAME, 32);
  const connectedSessionsRef = yield* Ref.make(new Map<string, number>());
  const lastActivityRef = yield* Ref.make(new Map<string, number>());
  const changesPubSub = yield* PubSub.unbounded<SessionCredentialChange>();
  const cookieName = resolveSessionCookieName({ mode: serverConfig.mode, port: serverConfig.port });

  const updateActivity = (sessionId: AuthSessionId) => Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const last = yield* Ref.get(lastActivityRef);
    if ((last.get(sessionId) ?? 0) + ACTIVITY_DEBOUNCE_MS < now) {
      yield* Ref.update(lastActivityRef, (m) => new Map(m).set(sessionId, now));
      yield* authSessions.updateLastActive({ sessionId, lastActiveAt: DateTime.make(now) });
    }
  });

  const verify: SessionCredentialServiceShape["verify"] = (token) =>
    Effect.gen(function* () {
      const [encodedPayload, signature] = token.split(".");
      if (!encodedPayload || !signature) return yield* new SessionCredentialError({ message: "Malformed token" });
      
      const claims = yield* decodeSessionClaims(base64UrlDecodeUtf8(encodedPayload)).pipe(Effect.mapError(e => new SessionCredentialError({ message: "Invalid payload", cause: e })));
      const row = yield* authSessions.getById({ sessionId: claims.sid });
      if (Option.isNone(row) || row.value.revokedAt !== null) return yield* new SessionCredentialError({ message: "Session invalid or revoked" });
      
      yield* updateActivity(claims.sid);
      return { sessionId: claims.sid, token, method: claims.method, client: toClientMetadata(row.value.client), expiresAt: DateTime.make(claims.exp).value, subject: claims.sub, role: claims.role };
    });

  return { cookieName, issue: () => { /* ... implementation ... */ } as any, verify, listActive: () => { /* ... */ } as any, revoke: () => { /* ... */ } as any, revokeAllExcept: () => { /* ... */ } as any, markConnected: () => { /* ... */ } as any, markDisconnected: () => { /* ... */ } as any, issueWebSocketToken: () => { /* ... */ } as any, verifyWebSocketToken: () => { /* ... */ } as any, streamChanges: Stream.fromPubSub(changesPubSub) } satisfies SessionCredentialServiceShape;
});

export const SessionCredentialServiceLive = Layer.effect(SessionCredentialService, makeSessionCredentialService).pipe(Layer.provideMerge(AuthSessionRepositoryLive));