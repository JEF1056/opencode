import { Instance } from "@opencode/core/instance/service"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { Session } from "@opencode/core/session"
import { Effect } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { Api } from "../api"
import { ConflictError, PermissionNotFoundError, PermissionSavedNotFoundError } from "@opencode/protocol/errors"
import { locationErrors, response, sessionInfo } from "../location"
import { missingSession } from "./session-error"

function missingRequest(id: Permission.ID) {
  return new PermissionNotFoundError({ requestID: id, message: `Permission request not found: ${id}` })
}

export const PermissionHandler = HttpApiBuilder.group(Api, "server.permission", (handlers) =>
  Effect.gen(function* () {
    const instances = yield* Instance.Service
    const sessions = yield* Session.Service
    const requireOwnedRequest = Effect.fnUntraced(function* (
      sessionID: Permission.Request["sessionID"],
      requestID: Permission.ID,
    ) {
      const permission = yield* Permission.Service
      const request = yield* permission.get(requestID)
      if (!request || request.sessionID !== sessionID) return yield* missingRequest(requestID)
      return { permission, request }
    })

    return handlers
      .handle(
        "permission.request.list",
        Effect.fnUntraced(function* () {
          const permission = yield* Permission.Service
          return yield* response(permission.list())
        }),
      )
      .handle(
        "session.permission.create",
        Effect.fnUntraced(function* (ctx) {
          const permission = yield* Permission.Service
          return {
            data: yield* permission
              .ask({
                id: ctx.payload.id,
                sessionID: ctx.params.sessionID,
                action: ctx.payload.action,
                resources: ctx.payload.resources,
                save: ctx.payload.save,
                metadata: ctx.payload.metadata,
                source: ctx.payload.source,
                agent: ctx.payload.agent,
              })
              .pipe(
                Effect.catchTag("Session.NotFoundError", missingSession),
                Effect.catchTag(
                  "Permission.AlreadyExistsError",
                  (error) =>
                    new ConflictError({
                      resource: error.requestID,
                      message: `Permission request already pending: ${error.requestID}`,
                    }),
                ),
              ),
          }
        }),
      )
      .handle(
        "session.permission.list",
        Effect.fnUntraced(function* (ctx) {
          const session = yield* sessionInfo(sessions, ctx.params.sessionID)
          // Pending permissions live in memory, so a Session without live capabilities has none.
          // Listing must not boot its Location: clients poll whole subagent trees, including
          // deleted worktrees.
          if (instances.live && !(yield* instances.live(session))) return { data: [] }
          const requests = yield* Permission.Service.use((permission) =>
            permission.forSession(ctx.params.sessionID),
          ).pipe(instances.provide(session), locationErrors)
          return { data: requests }
        }),
      )
      .handle(
        "session.permission.get",
        Effect.fnUntraced(function* (ctx) {
          // Resolve the request in the session's Location, not the request's (`x-opencode-directory` may be
          // absent, falling back to the server's cwd), so a reply or get for a side thread finds its request.
          const session = yield* sessionInfo(sessions, ctx.params.sessionID)
          return yield* Effect.gen(function* () {
            const owned = yield* requireOwnedRequest(ctx.params.sessionID, ctx.params.requestID)
            return { data: owned.request }
          }).pipe(instances.provide(session), locationErrors)
        }),
      )
      .handle(
        "session.permission.reply",
        Effect.fnUntraced(function* (ctx) {
          // Resolve the request in the session's Location, not the request's (`x-opencode-directory` may be
          // absent, falling back to the server's cwd), so a reply for a side thread finds its request.
          const session = yield* sessionInfo(sessions, ctx.params.sessionID)
          return yield* Effect.gen(function* () {
            const permission = yield* Permission.Service
            // A stale "always" (the request's Location restarted before the reply landed) persists the grant from the
            // client's copy of the request instead of 404ing, so the user is not re-asked after a restart.
            const staleAlways =
              ctx.payload.decision === "always" &&
              (ctx.payload.save?.length ?? 0) > 0 &&
              !(yield* permission.get(ctx.params.requestID))
            if (staleAlways) {
              yield* permission
                .reply({
                  requestID: ctx.params.requestID,
                  reply: "always",
                  action: ctx.payload.action,
                  save: ctx.payload.save,
                })
                .pipe(Effect.catchTag("Permission.NotFoundError", () => missingRequest(ctx.params.requestID)))
              return HttpApiSchema.NoContent.make()
            }
            const owned = yield* requireOwnedRequest(ctx.params.sessionID, ctx.params.requestID)
            yield* owned.permission
              .reply({ requestID: ctx.params.requestID, reply: ctx.payload.decision, message: ctx.payload.message })
              .pipe(Effect.catchTag("Permission.NotFoundError", () => missingRequest(ctx.params.requestID)))
            return HttpApiSchema.NoContent.make()
          }).pipe(instances.provide(session), locationErrors)
        }),
      )
      .handle(
        "permission.saved.list",
        Effect.fnUntraced(function* (ctx) {
          const location = yield* Location.Service
          const saved = yield* PermissionSaved.Service
          return {
            data: yield* saved.list({
              projectID: ctx.query.projectID ?? location.project.id,
            }),
          }
        }),
      )
      .handle(
        "permission.saved.update",
        Effect.fnUntraced(function* (ctx) {
          const saved = yield* PermissionSaved.Service
          return {
            data: yield* saved
              .update({ id: ctx.params.id, action: ctx.payload.action, resource: ctx.payload.resource })
              .pipe(
                Effect.catchTags({
                  "PermissionSaved.NotFoundError": (error) =>
                    new PermissionSavedNotFoundError({
                      id: error.id,
                      message: `Saved permission not found: ${error.id}`,
                    }),
                  "PermissionSaved.ConflictError": (error) =>
                    new ConflictError({
                      resource: error.id,
                      message: `A saved permission already allows ${error.action} for ${error.resource}`,
                    }),
                }),
              ),
          }
        }),
      )
      .handle(
        "permission.saved.remove",
        Effect.fnUntraced(function* (ctx) {
          const saved = yield* PermissionSaved.Service
          yield* saved.remove(ctx.params.id)
          return HttpApiSchema.NoContent.make()
        }),
      )
  }),
)
