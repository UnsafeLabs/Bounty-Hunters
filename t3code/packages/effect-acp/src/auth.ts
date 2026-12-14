import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as AcpError from "./errors.ts";

/** JSON-RPC error code agents use to report that authorization is required. */
export const AUTH_REQUIRED_ERROR_CODE = -32000;
/** HTTP status agents may surface when the session token is no longer valid. */
export const UNAUTHORIZED_STATUS_CODE = 401;

/**
 * Detects the ACP equivalent of a `401 Unauthorized` response: either the
 * HTTP-style status code or the protocol-level `auth_required` error.
 */
export const isUnauthorizedError = (error: AcpError.AcpError): boolean =>
  error._tag === "AcpRequestError" &&
  (error.code === UNAUTHORIZED_STATUS_CODE || error.code === AUTH_REQUIRED_ERROR_CODE);

export interface AcpTokenPair {
  readonly accessToken: string;
  readonly refreshToken: string;
}

/**
 * The custom retry schedule for re-authentication: exactly one retry is
 * attempted before the failure propagates to the caller.
 */
export const reauthSchedule = Schedule.recurs(1);

export interface SessionAuthHandlers {
  /**
   * Fires with the id of the expired session before re-authentication begins,
   * giving the embedder a chance to react (log, persist state, notify UI).
   */
  readonly onSessionExpired?: (sessionId: string) => Effect.Effect<void>;
  /** Releases the resources of a session that is no longer active. */
  readonly releaseSession: (sessionId: string) => Effect.Effect<void, AcpError.AcpError>;
  /**
   * Exchanges the stored refresh token for a fresh token pair. Returning
   * `undefined` keeps the currently stored tokens.
   */
  readonly reauthenticate: (
    refreshToken: string | undefined,
  ) => Effect.Effect<AcpTokenPair | undefined, AcpError.AcpError>;
  /** Establishes a replacement session with the (possibly refreshed) tokens. */
  readonly openSession: (
    tokens: AcpTokenPair | undefined,
  ) => Effect.Effect<string, AcpError.AcpError>;
}

export interface SessionAuth {
  readonly accessToken: Effect.Effect<string | undefined>;
  readonly refreshToken: Effect.Effect<string | undefined>;
  readonly sessionId: Effect.Effect<string | undefined>;
  /** Stores the access and refresh tokens separately in the client state. */
  readonly setTokens: (tokens: AcpTokenPair | undefined) => Effect.Effect<void>;
  readonly setSession: (sessionId: string | undefined) => Effect.Effect<void>;
  /**
   * Runs an RPC action with the current session state. When the agent answers
   * with an unauthorized error, the session is re-authenticated (retrying
   * exactly once) while concurrent requests are queued and replayed once the
   * replacement session is established. If re-authentication fails, every
   * queued request fails with an `AcpAuthenticationError`.
   */
  readonly run: <A>(
    action: (
      sessionId: string | undefined,
      tokens: AcpTokenPair | undefined,
    ) => Effect.Effect<A, AcpError.AcpError>,
  ) => Effect.Effect<A, AcpError.AcpError>;
}

/**
 * In-flight re-authentication. Concurrent requests queue on `done` and are
 * replayed (or failed with an `AcpAuthenticationError`) once it completes.
 */
interface RefreshWaiter {
  readonly done: Deferred.Deferred<void, AcpError.AcpError>;
}

export const makeSessionAuth = Effect.fn("effect-acp/SessionAuth")(function* (
  handlers: SessionAuthHandlers,
): Effect.fn.Return<SessionAuth, never, Scope.Scope> {
  // The access and refresh tokens are stored separately in the client state.
  const accessTokenRef = yield* Ref.make<string | undefined>(undefined);
  const refreshTokenRef = yield* Ref.make<string | undefined>(undefined);
  const sessionRef = yield* Ref.make<string | undefined>(undefined);
  const refreshRef = yield* Ref.make<RefreshWaiter | undefined>(undefined);
  // Counts the completed session swaps, used to detect that another fiber
  // already refreshed the session between a 401 and the re-auth attempt.
  const generationRef = yield* Ref.make(0);
  const refreshLock = yield* Semaphore.make(1);
  // The swap finalizers are bound to the scope the auth state was created in
  // (the client scope in production), so the newest session is released on
  // shutdown rather than when the requesting fiber finishes.
  const scope = yield* Scope.Scope;

  const currentTokens: Effect.Effect<AcpTokenPair | undefined> = Effect.map(
    Effect.all([Ref.get(accessTokenRef), Ref.get(refreshTokenRef)]),
    ([accessToken, refreshToken]) =>
      accessToken !== undefined && refreshToken !== undefined
        ? { accessToken, refreshToken }
        : undefined,
  );

  const releaseSessionQuietly = (sessionId: string | undefined) =>
    sessionId === undefined
      ? Effect.void
      : handlers.releaseSession(sessionId).pipe(Effect.catch(() => Effect.void));

  /**
   * Tears down the expired session, re-authenticates with the custom
   * single-retry schedule and opens the replacement session. The whole retry
   * logic is wrapped in `Effect.acquireRelease` so the session acquired here
   * is released when the client scope closes.
   */
  const swapSession = Effect.acquireRelease(
    Effect.gen(function* () {
      const expiredSessionId = yield* Ref.get(sessionRef);
      if (expiredSessionId !== undefined && handlers.onSessionExpired !== undefined) {
        yield* handlers.onSessionExpired(expiredSessionId);
      }
      yield* releaseSessionQuietly(expiredSessionId);
      const refreshed = yield* Effect.retry(
        handlers.reauthenticate(yield* Ref.get(refreshTokenRef)),
        reauthSchedule,
      );
      if (refreshed !== undefined) {
        yield* Ref.set(accessTokenRef, refreshed.accessToken);
        yield* Ref.set(refreshTokenRef, refreshed.refreshToken);
      }
      const tokens = yield* currentTokens;
      const sessionId = yield* handlers.openSession(tokens);
      yield* Ref.set(sessionRef, sessionId);
      return sessionId;
    }),
    (sessionId) =>
      Effect.flatMap(Ref.get(sessionRef), (current) =>
        current === sessionId ? releaseSessionQuietly(sessionId) : Effect.void,
      ),
  );

  const runAction = <A>(
    action: (
      sessionId: string | undefined,
      tokens: AcpTokenPair | undefined,
    ) => Effect.Effect<A, AcpError.AcpError>,
  ): Effect.Effect<A, AcpError.AcpError> =>
    Effect.flatMap(currentTokens, (tokens) =>
      Effect.flatMap(Ref.get(sessionRef), (sessionId) => action(sessionId, tokens)),
    );

  const refreshAndReplay = <A>(
    action: (
      sessionId: string | undefined,
      tokens: AcpTokenPair | undefined,
    ) => Effect.Effect<A, AcpError.AcpError>,
  ): Effect.Effect<A, AcpError.AcpError> =>
    Effect.flatMap(Ref.get(generationRef), (observedGeneration) =>
      Effect.flatMap(
        refreshLock.withPermits(1)(
          Effect.flatMap(Ref.get(refreshRef), (refresh) =>
            refresh !== undefined
              ? // Another fiber is already re-authenticating; queue behind it.
                Deferred.await(refresh.done)
              : Effect.flatMap(Ref.get(generationRef), (currentGeneration) =>
                  currentGeneration === observedGeneration
                    ? Effect.gen(function* () {
                        const done = yield* Deferred.make<void, AcpError.AcpError>();
                        yield* Ref.set(refreshRef, { done });
                        const exit = yield* Effect.exit(
                          Effect.provideService(Scope.Scope, scope)(swapSession),
                        );
                        yield* Ref.set(refreshRef, undefined);
                        if (Exit.isSuccess(exit)) {
                          yield* Ref.update(generationRef, (generation) => generation + 1);
                          yield* Deferred.succeed(done, undefined);
                        } else {
                          // Every queued request fails with a typed error.
                          yield* Deferred.fail(
                            done,
                            new AcpError.AcpAuthenticationError({
                              detail: "Re-authentication failed",
                              cause: Cause.squash(exit.cause),
                            }),
                          );
                          return yield* Effect.failCause(exit.cause);
                        }
                      })
                    : Effect.void,
                ),
          ),
        ),
        () => runAction(action),
      ),
    );

  const run = <A>(
    action: (
      sessionId: string | undefined,
      tokens: AcpTokenPair | undefined,
    ) => Effect.Effect<A, AcpError.AcpError>,
  ): Effect.Effect<A, AcpError.AcpError> => {
    const attempt: Effect.Effect<A, AcpError.AcpError> = Effect.suspend(() =>
      Effect.flatMap(Ref.get(refreshRef), (refresh) =>
        refresh !== undefined
          ? Effect.andThen(Deferred.await(refresh.done), attempt)
          : runAction(action).pipe(
              Effect.catchIf(isUnauthorizedError, () => refreshAndReplay(action)),
            ),
      ),
    );
    return attempt;
  };

  return {
    accessToken: Ref.get(accessTokenRef),
    refreshToken: Ref.get(refreshTokenRef),
    sessionId: Ref.get(sessionRef),
    setTokens: (tokens) =>
      Effect.suspend(() =>
        tokens === undefined
          ? Ref.set(accessTokenRef, undefined).pipe(
              Effect.andThen(Ref.set(refreshTokenRef, undefined)),
            )
          : Ref.set(accessTokenRef, tokens.accessToken).pipe(
              Effect.andThen(Ref.set(refreshTokenRef, tokens.refreshToken)),
            ),
      ),
    setSession: (sessionId) => Ref.set(sessionRef, sessionId),
    run,
  };
});
