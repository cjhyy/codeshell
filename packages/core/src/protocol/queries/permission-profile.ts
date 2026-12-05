import { readRunPermissionProfile } from "../../session/run-permission-profile.js";
import { assertSafeSessionId } from "../../session/session-paths.js";
import { createErrorResponse, createResponse, ErrorCodes } from "../types.js";
import type { BuiltinQueryHandler } from "./context.js";

export const queryPermissionProfile: BuiltinQueryHandler = async (context, request, params) => {
  const { sessionId } = params;
  try {
    assertSafeSessionId(sessionId);
    if (Object.keys(params).some((key) => key !== "type" && key !== "sessionId"))
      throw new Error("Unexpected query parameter");
  } catch {
    context.send(
      createErrorResponse(request.id, ErrorCodes.InvalidParams, "A valid sessionId is required"),
    );
    return;
  }
  const manager = context.chatManager;
  if (manager?.isUnavailable(sessionId)) {
    context.send(createErrorResponse(request.id, ErrorCodes.SessionClosed, "Session is closed"));
    return;
  }
  const state = manager
    ? manager.readPermissionProfileState(sessionId)
    : context.engine?.getSessionManager().readSessionState(sessionId);
  if (!state || context.hiddenSessionKinds.includes(state.kind ?? "work")) {
    context.send(createErrorResponse(request.id, ErrorCodes.SessionNotFound, "Session not found"));
    return;
  }
  context.send(
    createResponse(request.id, {
      type: "permission_profile",
      data: readRunPermissionProfile(state),
    }),
  );
};
