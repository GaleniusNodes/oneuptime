import BaseModel from "../../../Models/DatabaseModels/DatabaseBaseModel/DatabaseBaseModel";
import ObjectID from "../../../Types/ObjectID";
import AuditLogAction from "../../../Types/AuditLog/AuditLogAction";
import { SessionAuditEvent } from "../../../Types/AuditLog/AuditLogSessionEvent";
import { SignInFailureAuditEvent } from "../../../Types/AuditLog/AuditLogSignInFailure";
import { SignInSettingsClearedAuditEvent } from "../../../Types/AuditLog/AuditLogSignInSettingsCleared";
import { StatusPageSessionAuditEvent } from "../../../Types/AuditLog/AuditLogStatusPageSession";
import DatabaseCommonInteractionProps from "../../../Types/BaseDatabase/DatabaseCommonInteractionProps";
import type { AuditLogRecorder } from "../../Enterprise/EnterpriseServerModule";

interface AuditEvent {
  action: AuditLogAction | "SignInSettingsCleared";
  resourceType: string | null;
  resourceId?: string | undefined;
  projectId?: string | undefined;
  actorUserId?: string | undefined;
  actorApiKeyId?: string | undefined;
  actorWorkflowId?: string | undefined;
  actorMcpGrantId?: string | undefined;
  subjectUserId?: string | undefined;
  statusPageId?: string | undefined;
  failedAttempts?: number | undefined;
}

function emit(events: ReadonlyArray<AuditEvent>): Promise<void> {
  const timestamp: string = new Date().toISOString();
  const lines: string = events
    .map((event: AuditEvent): string => {
      return JSON.stringify({
        type: "galenius.audit",
        version: 1,
        timestamp,
        ...event,
      });
    })
    .join("\n");

  return new Promise<void>(
    (resolve: () => void, reject: (error: Error) => void): void => {
      process.stdout.write(`${lines}\n`, (error?: Error | null): void => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    },
  );
}

function recordWrite(
  action: AuditLogAction,
  model: BaseModel,
  record: BaseModel,
  itemId: ObjectID | null,
  props: DatabaseCommonInteractionProps,
): Promise<void> {
  if (
    !itemId ||
    !(
      props.userId ||
      props.apiKeyId ||
      props.workflowId ||
      props.mcpOAuthGrantId
    )
  ) {
    return Promise.resolve();
  }

  const tenantColumn: string | null = model.getTenantColumn();
  const value: unknown = tenantColumn
    ? record.getColumnValue(tenantColumn)
    : null;
  const projectId: string | undefined =
    props.tenantId?.toString() ??
    (value instanceof ObjectID ? value.toString() : undefined);

  return emit([
    {
      action,
      resourceType: model.tableName,
      resourceId: itemId.toString(),
      projectId,
      actorUserId: props.userId?.toString(),
      actorApiKeyId: props.apiKeyId?.toString(),
      actorWorkflowId: props.workflowId?.toString(),
      actorMcpGrantId: props.mcpOAuthGrantId?.toString(),
    },
  ]);
}

const communityAuditRecorder: AuditLogRecorder = {
  recordCreate(
    data: Parameters<AuditLogRecorder["recordCreate"]>[0],
  ): Promise<void> {
    return recordWrite(
      AuditLogAction.Create,
      data.model,
      data.createdItem,
      data.createdItem.id,
      data.props,
    );
  },

  recordUpdate(
    data: Parameters<AuditLogRecorder["recordUpdate"]>[0],
  ): Promise<void> {
    return recordWrite(
      AuditLogAction.Update,
      data.model,
      data.before,
      data.itemId,
      data.props,
    );
  },

  recordDelete(
    data: Parameters<AuditLogRecorder["recordDelete"]>[0],
  ): Promise<void> {
    return recordWrite(
      AuditLogAction.Delete,
      data.model,
      data.deletedItem,
      data.itemId,
      data.props,
    );
  },

  recordDownload(
    data: Parameters<AuditLogRecorder["recordDownload"]>[0],
  ): Promise<void> {
    return recordWrite(
      AuditLogAction.Download,
      data.model,
      data.downloadedItem,
      data.itemId,
      data.props,
    );
  },

  recordSessionEvents(events: Array<SessionAuditEvent>): Promise<void> {
    return emit(
      events.map((event: SessionAuditEvent): AuditEvent => {
        return {
          action: event.action,
          resourceType: "UserSession",
          resourceId: event.sessionId.toString(),
          subjectUserId: event.userId.toString(),
        };
      }),
    );
  },

  recordSignInFailures(events: Array<SignInFailureAuditEvent>): Promise<void> {
    return emit(
      events.map((event: SignInFailureAuditEvent): AuditEvent => {
        return {
          action: AuditLogAction.SignInFailed,
          resourceType: "User",
          resourceId: event.userId.toString(),
          failedAttempts: event.failedAttempts,
        };
      }),
    );
  },

  recordSignInSettingsCleared(
    events: Array<SignInSettingsClearedAuditEvent>,
  ): Promise<void> {
    return emit(
      events.map((event: SignInSettingsClearedAuditEvent): AuditEvent => {
        return {
          action: "SignInSettingsCleared",
          resourceType: "User",
          resourceId: event.userId.toString(),
          actorUserId: event.clearedByUserId.toString(),
        };
      }),
    );
  },

  recordStatusPageSessionEvents(
    events: Array<StatusPageSessionAuditEvent>,
  ): Promise<void> {
    return emit(
      events.map((event: StatusPageSessionAuditEvent): AuditEvent => {
        return {
          action: event.action,
          resourceType: "StatusPagePrivateUserSession",
          resourceId: event.sessionId.toString(),
          projectId: event.projectId.toString(),
          statusPageId: event.statusPageId.toString(),
        };
      }),
    );
  },

  invalidateProjectSettings(): void {
    // The operator owns this installation-wide stream.
  },
};

export default communityAuditRecorder;
