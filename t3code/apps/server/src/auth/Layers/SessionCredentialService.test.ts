import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import type { ServerConfigShape } from "../../config.ts";
import { ServerConfig } from "../../config.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { SessionCredentialService } from "../Services/SessionCredentialService.ts";
import { ServerSecretStoreLive } from "./ServerSecretStore.ts";
import { SessionCredentialServiceLive } from "./SessionCredentialService.ts";

const makeServerConfigLayer = (
  overrides?: Partial<Pick<ServerConfigShape, "desktopBootstrapToken">>,
) =>
  Layer.effect(
    ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      return {
        ...config,
        ...overrides,
      } satisfies ServerConfigShape;
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-session-test-" })));

const makeSessionCredentialLayer = (
  overrides?: Partial<Pick<ServerConfigShape, "desktopBootstrapToken">>,
) =>
  SessionCredentialServiceLive.pipe(
    Layer.provide(SqlitePersistenceMemory),
    Layer.provide(ServerSecretStoreLive),
    Layer.provide(makeServerConfigLayer(overrides)),
  );

it.layer(NodeServices.layer)("SessionCredentialServiceLive", (it) => {
  it.effect("issues and verifies signed browser session tokens", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const issued = yield* sessions.issue({
        subject: "desktop-bootstrap",
        role: "owner",
        client: {
          label: "Desktop app",
          deviceType: "desktop",
          os: "macOS",
          browser: "Electron",
          ipAddress: "127.0.0.1",
        },
      });
      const verified = yield* sessions.verify(issued.token);

      expect(verified.method).toBe("browser-session-cookie");
      expect(verified.subject).toBe("desktop-bootstrap");
      expect(verified.role).toBe("owner");
      expect(verified.client.label).toBe("Desktop app");
      expect(verified.client.browser).toBe("Electron");
      expect(verified.expiresAt?.toString()).toBe(issued.expiresAt.toString());
    }).pipe(Effect.provide(makeSessionCredentialLayer())),
  );
  it.effect("rejects malformed session tokens", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const error = yield* Effect.flip(sessions.verify("not-a-session-token"));

      expect(error._tag).toBe("SessionCredentialError");
      expect(error.message).toContain("Malformed session token");
    }).pipe(Effect.provide(makeSessionCredentialLayer())),
  );
  it.effect("verifies session tokens against the Effect clock", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const issued = yield* sessions.issue({
        method: "bearer-session-token",
        subject: "test-clock",
      });
      const verified = yield* sessions.verify(issued.token);

      expect(verified.method).toBe("bearer-session-token");
      expect(verified.subject).toBe("test-clock");
      expect(verified.role).toBe("client");
    }).pipe(Effect.provide(Layer.merge(makeSessionCredentialLayer(), TestClock.layer()))),
  );

  it.effect("rejects websocket tokens once the parent session has expired", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const issued = yield* sessions.issue({
        method: "bearer-session-token",
        subject: "short-lived",
        ttl: Duration.seconds(1),
      });
      const websocket = yield* sessions.issueWebSocketToken(issued.sessionId);

      yield* TestClock.adjust(Duration.seconds(2));

      const error = yield* Effect.flip(sessions.verifyWebSocketToken(websocket.token));
      expect(error.message).toContain("expired");
    }).pipe(Effect.provide(Layer.merge(makeSessionCredentialLayer(), TestClock.layer()))),
  );

  it.effect("lists active sessions, tracks connectivity, and revokes other sessions", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const owner = yield* sessions.issue({
        subject: "desktop-bootstrap",
        role: "owner",
        client: {
          label: "Desktop app",
          deviceType: "desktop",
          os: "macOS",
          browser: "Electron",
        },
      });
      const client = yield* sessions.issue({
        subject: "one-time-token",
        role: "client",
        client: {
          label: "Julius iPhone",
          deviceType: "mobile",
          os: "iOS",
          browser: "Safari",
          ipAddress: "192.168.1.88",
        },
      });

      yield* sessions.markConnected(client.sessionId);
      const beforeRevoke = yield* sessions.listActive();
      const revokedCount = yield* sessions.revokeAllExcept(owner.sessionId);
      const afterRevoke = yield* sessions.listActive();
      const revokedClient = yield* Effect.flip(sessions.verify(client.token));

      expect(beforeRevoke).toHaveLength(2);
      expect(beforeRevoke.find((entry) => entry.sessionId === client.sessionId)?.connected).toBe(
        true,
      );
      expect(beforeRevoke.find((entry) => entry.sessionId === client.sessionId)?.client.label).toBe(
        "Julius iPhone",
      );
      expect(
        beforeRevoke.find((entry) => entry.sessionId === owner.sessionId)?.client.deviceType,
      ).toBe("desktop");
      expect(revokedCount).toBe(1);
      expect(afterRevoke).toHaveLength(1);
      expect(afterRevoke[0]?.sessionId).toBe(owner.sessionId);
      expect(revokedClient.message).toContain("revoked");
    }).pipe(Effect.provide(makeSessionCredentialLayer())),
  );

  it.effect("persists lastConnectedAt on first connect and updates it after reconnect", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const issued = yield* sessions.issue({
        subject: "reconnect-test",
        method: "bearer-session-token",
      });

      const beforeConnect = yield* sessions.listActive();
      expect(beforeConnect[0]?.lastConnectedAt).toBeNull();

      yield* TestClock.adjust(Duration.seconds(1));
      yield* sessions.markConnected(issued.sessionId);
      const firstConnect = yield* sessions.listActive();
      const firstConnectedAt = firstConnect[0]?.lastConnectedAt;

      expect(firstConnect[0]?.connected).toBe(true);
      expect(firstConnectedAt).not.toBeNull();

      yield* TestClock.adjust(Duration.seconds(1));
      yield* sessions.markConnected(issued.sessionId);
      const stillConnected = yield* sessions.listActive();

      expect(stillConnected[0]?.lastConnectedAt?.toString()).toBe(firstConnectedAt?.toString());

      yield* sessions.markDisconnected(issued.sessionId);
      yield* sessions.markDisconnected(issued.sessionId);
      const afterDisconnect = yield* sessions.listActive();

      expect(afterDisconnect[0]?.connected).toBe(false);
      expect(afterDisconnect[0]?.lastConnectedAt?.toString()).toBe(firstConnectedAt?.toString());

      yield* TestClock.adjust(Duration.seconds(1));
      yield* sessions.markConnected(issued.sessionId);
      const afterReconnect = yield* sessions.listActive();

      expect(afterReconnect[0]?.connected).toBe(true);
      expect(afterReconnect[0]?.lastConnectedAt).not.toBeNull();
      expect(afterReconnect[0]?.lastConnectedAt?.toString()).not.toBe(firstConnectedAt?.toString());
    }).pipe(Effect.provide(Layer.merge(makeSessionCredentialLayer(), TestClock.layer()))),
  );

  it.effect("records device metadata for each authenticated session", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      yield* sessions.issue({
        subject: "desktop-bootstrap",
        role: "owner",
        client: {
          label: "Work laptop",
          deviceType: "desktop",
          deviceName: "Chrome on macOS",
          os: "macOS",
          browser: "Chrome",
          ipAddress: "127.0.0.1",
        },
      });
      yield* sessions.issue({
        subject: "one-time-token",
        role: "client",
        client: {
          deviceType: "mobile",
          deviceName: "Safari on iOS",
          os: "iOS",
          browser: "Safari",
          ipAddress: "192.168.1.88",
        },
      });

      const listed = yield* sessions.listSessions();

      expect(listed).toHaveLength(2);
      const owner = listed.find((entry) => entry.role === "owner");
      const client = listed.find((entry) => entry.role === "client");
      expect(owner?.client.deviceName).toBe("Chrome on macOS");
      expect(owner?.client.deviceType).toBe("desktop");
      expect(owner?.client.browser).toBe("Chrome");
      expect(client?.client.deviceName).toBe("Safari on iOS");
      expect(client?.client.deviceType).toBe("mobile");
      expect(client?.lastActiveAt).toBeNull();
    }).pipe(Effect.provide(makeSessionCredentialLayer())),
  );

  it.effect("listSessions returns active sessions sorted by last activity", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const first = yield* sessions.issue({
        subject: "first",
        method: "bearer-session-token",
      });
      yield* TestClock.adjust(Duration.minutes(1));
      const second = yield* sessions.issue({
        subject: "second",
        method: "bearer-session-token",
      });
      yield* TestClock.adjust(Duration.minutes(1));
      const third = yield* sessions.issue({
        subject: "third",
        method: "bearer-session-token",
      });

      // Activity happens in the opposite order of issuance: `third` records
      // activity first, `first` becomes the most recently active, and
      // `second` never recorded activity so it falls back to its issue time.
      yield* sessions.trackActivity(third.sessionId);
      yield* TestClock.adjust(Duration.minutes(2));
      yield* sessions.trackActivity(first.sessionId);

      const listed = yield* sessions.listSessions();

      expect(listed.map((entry) => entry.sessionId)).toEqual([
        first.sessionId,
        third.sessionId,
        second.sessionId,
      ]);
      expect(listed[0]?.lastActiveAt?.toString()).not.toBeNull();
      expect(listed[1]?.lastActiveAt?.toString()).not.toBeNull();
      expect(listed[2]?.lastActiveAt).toBeNull();
    }).pipe(Effect.provide(Layer.merge(makeSessionCredentialLayer(), TestClock.layer()))),
  );

  it.effect("revoked sessions immediately fail authentication checks", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const issued = yield* sessions.issue({
        subject: "revocation-test",
        method: "bearer-session-token",
      });
      const beforeRevocation = yield* sessions.verify(issued.token);
      expect(beforeRevocation.sessionId).toBe(issued.sessionId);

      const revoked = yield* sessions.revokeSession(issued.sessionId);
      expect(revoked).toBe(true);

      const error = yield* Effect.flip(sessions.verify(issued.token));
      expect(error._tag).toBe("SessionCredentialError");
      expect(error.message).toContain("revoked");

      // Revoking again is a no-op since the session is already revoked.
      const revokedAgain = yield* sessions.revokeSession(issued.sessionId);
      expect(revokedAgain).toBe(false);
    }).pipe(Effect.provide(makeSessionCredentialLayer())),
  );

  it.effect("revokeAllOtherSessions keeps only the current session active", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const current = yield* sessions.issue({
        subject: "current",
        method: "bearer-session-token",
      });
      const otherOne = yield* sessions.issue({
        subject: "other-one",
        method: "bearer-session-token",
      });
      const otherTwo = yield* sessions.issue({
        subject: "other-two",
        method: "bearer-session-token",
      });

      const revokedCount = yield* sessions.revokeAllOtherSessions(current.sessionId);
      expect(revokedCount).toBe(2);

      const remaining = yield* sessions.listSessions();
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.sessionId).toBe(current.sessionId);
      expect(remaining[0]?.current).toBe(false);

      const otherOneError = yield* Effect.flip(sessions.verify(otherOne.token));
      expect(otherOneError.message).toContain("revoked");
      const otherTwoError = yield* Effect.flip(sessions.verify(otherTwo.token));
      expect(otherTwoError.message).toContain("revoked");

      const stillValid = yield* sessions.verify(current.token);
      expect(stillValid.sessionId).toBe(current.sessionId);
    }).pipe(Effect.provide(makeSessionCredentialLayer())),
  );

  it.effect("debounces last_active_at writes to one write per five minute window", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionCredentialService;
      const issued = yield* sessions.issue({
        subject: "activity-test",
        method: "bearer-session-token",
      });

      // The first authenticated request records activity immediately.
      yield* sessions.verify(issued.token);
      const firstWrite = yield* sessions.listSessions();
      const firstActiveAt = firstWrite[0]?.lastActiveAt;
      expect(firstActiveAt).not.toBeNull();

      // Requests inside the five minute window do not touch the database.
      yield* TestClock.adjust(Duration.minutes(4));
      yield* sessions.verify(issued.token);
      yield* sessions.trackActivity(issued.sessionId);
      const debounced = yield* sessions.listSessions();
      expect(debounced[0]?.lastActiveAt?.toString()).toBe(firstActiveAt?.toString());

      // Once the window has elapsed, the next request writes again.
      yield* TestClock.adjust(Duration.minutes(2));
      yield* sessions.verify(issued.token);
      const afterWindow = yield* sessions.listSessions();
      expect(afterWindow[0]?.lastActiveAt?.toString()).not.toBe(firstActiveAt?.toString());
    }).pipe(Effect.provide(Layer.merge(makeSessionCredentialLayer(), TestClock.layer()))),
  );
});
