-- The database of a real v0.1.0 app (July 2026, upgrade step 34), made by running that release's own
-- code with a scripted agent: one project, a thread with two answered messages and an archived one.
-- {{ROOT}} stands for the app's data folder. It is history: never edit it to make a test pass.
PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE IF NOT EXISTS "effect_sql_migrations" (
  migration_id integer PRIMARY KEY NOT NULL,
  created_at datetime NOT NULL DEFAULT current_timestamp,
  name VARCHAR(255) NOT NULL
);
INSERT INTO effect_sql_migrations VALUES(1,'2026-12-23 07:16:17','OrchestrationEvents');
INSERT INTO effect_sql_migrations VALUES(2,'2026-12-23 07:16:17','OrchestrationCommandReceipts');
INSERT INTO effect_sql_migrations VALUES(3,'2026-12-23 07:16:17','CheckpointDiffBlobs');
INSERT INTO effect_sql_migrations VALUES(4,'2026-12-23 07:16:17','ProviderSessionRuntime');
INSERT INTO effect_sql_migrations VALUES(5,'2026-12-23 07:16:17','Projections');
INSERT INTO effect_sql_migrations VALUES(6,'2026-12-23 07:16:17','ProjectionThreadSessionRuntimeModeColumns');
INSERT INTO effect_sql_migrations VALUES(7,'2026-12-23 07:16:17','ProjectionThreadMessageAttachments');
INSERT INTO effect_sql_migrations VALUES(8,'2026-12-23 07:16:17','ProjectionThreadActivitySequence');
INSERT INTO effect_sql_migrations VALUES(9,'2026-12-23 07:16:17','ProviderSessionRuntimeMode');
INSERT INTO effect_sql_migrations VALUES(10,'2026-12-23 07:16:17','ProjectionThreadsRuntimeMode');
INSERT INTO effect_sql_migrations VALUES(11,'2026-12-23 07:16:17','OrchestrationThreadCreatedRuntimeMode');
INSERT INTO effect_sql_migrations VALUES(12,'2026-12-23 07:16:17','ProjectionThreadsInteractionMode');
INSERT INTO effect_sql_migrations VALUES(13,'2026-12-23 07:16:17','ProjectionThreadProposedPlans');
INSERT INTO effect_sql_migrations VALUES(14,'2026-12-23 07:16:17','ProjectionThreadProposedPlanImplementation');
INSERT INTO effect_sql_migrations VALUES(15,'2026-12-23 07:16:17','ProjectionTurnsSourceProposedPlan');
INSERT INTO effect_sql_migrations VALUES(16,'2026-12-23 07:16:17','CanonicalizeModelSelections');
INSERT INTO effect_sql_migrations VALUES(17,'2026-12-23 07:16:17','ProjectionThreadsArchivedAt');
INSERT INTO effect_sql_migrations VALUES(18,'2026-12-23 07:16:17','ProjectionThreadsArchivedAtIndex');
INSERT INTO effect_sql_migrations VALUES(19,'2026-12-23 07:16:17','ProjectionSnapshotLookupIndexes');
INSERT INTO effect_sql_migrations VALUES(20,'2026-12-23 07:16:17','AuthAccessManagement');
INSERT INTO effect_sql_migrations VALUES(21,'2026-12-23 07:16:17','AuthSessionClientMetadata');
INSERT INTO effect_sql_migrations VALUES(22,'2026-12-23 07:16:17','AuthSessionLastConnectedAt');
INSERT INTO effect_sql_migrations VALUES(23,'2026-12-23 07:16:17','ProjectionThreadShellSummary');
INSERT INTO effect_sql_migrations VALUES(24,'2026-12-23 07:16:17','BackfillProjectionThreadShellSummary');
INSERT INTO effect_sql_migrations VALUES(25,'2026-12-23 07:16:17','CleanupInvalidProjectionPendingApprovals');
INSERT INTO effect_sql_migrations VALUES(26,'2026-12-23 07:16:17','CanonicalizeModelSelectionOptions');
INSERT INTO effect_sql_migrations VALUES(27,'2026-12-23 07:16:17','ProviderSessionRuntimeInstanceId');
INSERT INTO effect_sql_migrations VALUES(28,'2026-12-23 07:16:17','ProjectionThreadSessionInstanceId');
INSERT INTO effect_sql_migrations VALUES(29,'2026-12-23 07:16:17','ProjectionThreadDetailOrderingIndexes');
INSERT INTO effect_sql_migrations VALUES(30,'2026-12-23 07:16:17','ProjectionThreadShellArchiveIndexes');
INSERT INTO effect_sql_migrations VALUES(31,'2026-12-23 07:16:17','ProjectionThreadSessionPendingBackgroundTasks');
INSERT INTO effect_sql_migrations VALUES(32,'2026-12-23 07:16:17','ProjectionThreadsPinnedAt');
INSERT INTO effect_sql_migrations VALUES(33,'2026-12-23 07:16:17','ProjectionProjectsKind');
INSERT INTO effect_sql_migrations VALUES(34,'2026-12-23 07:16:17','CommandReceiptAcceptedAtIndex');
CREATE TABLE orchestration_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      aggregate_kind TEXT NOT NULL,
      stream_id TEXT NOT NULL,
      stream_version INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      command_id TEXT,
      causation_event_id TEXT,
      correlation_id TEXT,
      actor_kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      metadata_json TEXT NOT NULL
    );
INSERT INTO orchestration_events VALUES(1,'5e93f916-38e7-4e8f-aff0-5b1dc859f8ab','project','project-garden',0,'project.created','2026-07-03T09:00:00.000Z','old-project',NULL,'old-project','client','{"projectId":"project-garden","kind":"workspace","title":"Garden planner","workspaceRoot":"{{ROOT}}/workspace","defaultModelSelection":{"instanceId":"codex","model":"gpt-5.4"},"scripts":[],"createdAt":"2026-07-03T09:00:00.000Z","updatedAt":"2026-07-03T09:00:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(2,'8fca3374-bb1a-4698-9361-ecd598ea5493','thread','thread-beds',0,'thread.created','2026-07-03T09:01:00.000Z','old-create-thread-beds',NULL,'old-create-thread-beds','client','{"threadId":"thread-beds","projectId":"project-garden","title":"Plan the spring beds","modelSelection":{"instanceId":"codex","model":"gpt-5.4"},"runtimeMode":"approval-required","interactionMode":"default","branch":null,"worktreePath":null,"createdAt":"2026-07-03T09:01:00.000Z","updatedAt":"2026-07-03T09:01:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(3,'915cf8d5-f300-4008-ab2a-411a8a562882','thread','thread-beds',1,'thread.message-sent','2026-07-03T09:02:00.000Z','old-turn-thread-beds-0',NULL,'old-turn-thread-beds-0','client','{"threadId":"thread-beds","messageId":"old-message-thread-beds-0","role":"user","text":"Which beds get the most sun?","attachments":[],"turnId":null,"streaming":false,"createdAt":"2026-07-03T09:02:00.000Z","updatedAt":"2026-07-03T09:02:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(4,'d266f766-02f3-4ed8-8f3b-6252818ddce9','thread','thread-beds',2,'thread.session-set','2026-07-03T09:02:00.000Z','old-turn-thread-beds-0','915cf8d5-f300-4008-ab2a-411a8a562882','old-turn-thread-beds-0','client','{"threadId":"thread-beds","session":{"threadId":"thread-beds","status":"starting","providerName":null,"providerInstanceId":"codex","providerSessionId":null,"providerThreadId":null,"runtimeMode":"approval-required","activeTurnId":null,"lastError":null,"updatedAt":"2026-07-03T09:02:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(5,'863ca51a-806b-4658-af7b-1556849f2d79','thread','thread-beds',3,'thread.turn-start-requested','2026-07-03T09:02:00.000Z','old-turn-thread-beds-0','915cf8d5-f300-4008-ab2a-411a8a562882','old-turn-thread-beds-0','client','{"threadId":"thread-beds","messageId":"old-message-thread-beds-0","runtimeMode":"approval-required","interactionMode":"default","createdAt":"2026-07-03T09:02:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(6,'6874a78a-91bd-488e-b92c-f9c9e680cf62','thread','thread-beds',4,'thread.activity-appended','2026-07-03T09:02:00.000Z','provider:863ca51a-806b-4658-af7b-1556849f2d79:thread-turn-preparing-activity',NULL,'provider:863ca51a-806b-4658-af7b-1556849f2d79:thread-turn-preparing-activity','provider','{"threadId":"thread-beds","activity":{"id":"activity:863ca51a-806b-4658-af7b-1556849f2d79:provider-turn-preparing","tone":"info","kind":"provider.turn.preparing","summary":"Preparing provider turn","payload":{"phase":"preparing","detail":"Preparing context and provider session before handing off to the provider"},"turnId":null,"createdAt":"2026-07-03T09:02:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(7,'7eb7361f-bb42-4b55-b7cd-7ddb77be118a','thread','thread-beds',5,'thread.session-set','2026-07-03T09:02:00.000Z','server:provider-session-set:271c8451-2837-4bf8-8f39-97e7eea8825f',NULL,'server:provider-session-set:271c8451-2837-4bf8-8f39-97e7eea8825f','server','{"threadId":"thread-beds","session":{"threadId":"thread-beds","status":"starting","providerName":"codex","providerInstanceId":"codex","runtimeMode":"approval-required","activeTurnId":null,"lastError":null,"updatedAt":"2026-07-03T09:02:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(8,'acbd9122-3674-4c45-bafa-d4852668ffe1','thread','thread-beds',6,'thread.session-set','2026-12-23T07:16:17.820Z','server:provider-session-set:fbd92065-d7f9-44d3-b5a6-a923632c449c',NULL,'server:provider-session-set:fbd92065-d7f9-44d3-b5a6-a923632c449c','server','{"threadId":"thread-beds","session":{"threadId":"thread-beds","status":"running","providerName":"codex","providerInstanceId":"codex","providerSessionId":null,"providerThreadId":null,"runtimeMode":"approval-required","activeTurnId":"turn-1","pendingBackgroundTaskCount":0,"lastError":null,"updatedAt":"2026-12-23T07:16:17.820Z"}}','{}');
INSERT INTO orchestration_events VALUES(9,'c8be2316-9ae5-4563-82f0-1c85c528d49d','thread','thread-beds',7,'thread.session-set','2026-07-03T09:02:00.000Z','provider:33bdeba5-6d73-45cd-b149-595d1103f5e1:thread-session-set:ecfdef50-5da6-427a-a0d5-cc8f4ece351b',NULL,'provider:33bdeba5-6d73-45cd-b149-595d1103f5e1:thread-session-set:ecfdef50-5da6-427a-a0d5-cc8f4ece351b','provider','{"threadId":"thread-beds","session":{"threadId":"thread-beds","status":"running","providerName":"codex","providerInstanceId":"codex","providerSessionId":null,"providerThreadId":null,"runtimeMode":"approval-required","activeTurnId":"turn-1","pendingBackgroundTaskCount":0,"lastError":null,"updatedAt":"2026-07-03T09:02:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(10,'1a57c4c8-45ca-434f-abf3-dcbc33178ab4','thread','thread-beds',8,'thread.activity-appended','2026-07-03T09:02:00.000Z','provider:33bdeba5-6d73-45cd-b149-595d1103f5e1:thread-activity-append:9c13861b-3b26-48ea-aa41-8e6dc8640c56',NULL,'provider:33bdeba5-6d73-45cd-b149-595d1103f5e1:thread-activity-append:9c13861b-3b26-48ea-aa41-8e6dc8640c56','provider','{"threadId":"thread-beds","activity":{"id":"33bdeba5-6d73-45cd-b149-595d1103f5e1","tone":"thinking","kind":"provider.turn.started","summary":"Waiting for model response","payload":{"phase":"waiting-for-model","provider":"codex","detail":"Provider accepted the turn and is preparing a response"},"createdAt":"2026-07-03T09:02:00.000Z","turnId":"turn-1"}}','{}');
INSERT INTO orchestration_events VALUES(11,'123068f9-fbcc-4e37-a8c9-c4702b9a728c','thread','thread-beds',9,'thread.session-set','2026-07-03T09:02:00.000Z','provider:8317cdc9-9b0f-49ef-9739-b941fd259b2b:thread-session-set:2edca998-7d62-4c84-a59c-4e88424fb94f',NULL,'provider:8317cdc9-9b0f-49ef-9739-b941fd259b2b:thread-session-set:2edca998-7d62-4c84-a59c-4e88424fb94f','provider','{"threadId":"thread-beds","session":{"threadId":"thread-beds","status":"ready","providerName":"codex","providerInstanceId":"codex","providerSessionId":null,"providerThreadId":null,"runtimeMode":"approval-required","activeTurnId":null,"pendingBackgroundTaskCount":0,"lastError":null,"updatedAt":"2026-07-03T09:02:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(12,'5540654c-f608-4937-9f6e-00eb213b7437','thread','thread-beds',10,'thread.message-sent','2026-07-03T09:02:00.000Z','provider:8317cdc9-9b0f-49ef-9739-b941fd259b2b:assistant-delta-finalize-fallback:06e9f2ee-f634-476a-b854-42420a71efc1',NULL,'provider:8317cdc9-9b0f-49ef-9739-b941fd259b2b:assistant-delta-finalize-fallback:06e9f2ee-f634-476a-b854-42420a71efc1','provider','{"threadId":"thread-beds","messageId":"assistant:thread-beds-0-reply","role":"assistant","text":"The two beds along the south wall.","turnId":"turn-1","streaming":true,"createdAt":"2026-07-03T09:02:00.000Z","updatedAt":"2026-07-03T09:02:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(13,'93c1e729-75c8-4051-9668-32bd417c52b1','thread','thread-beds',11,'thread.message-sent','2026-07-03T09:02:00.000Z','provider:8317cdc9-9b0f-49ef-9739-b941fd259b2b:assistant-complete-finalize:a42f9a20-467c-4b94-b404-a47a85613e98',NULL,'provider:8317cdc9-9b0f-49ef-9739-b941fd259b2b:assistant-complete-finalize:a42f9a20-467c-4b94-b404-a47a85613e98','provider','{"threadId":"thread-beds","messageId":"assistant:thread-beds-0-reply","role":"assistant","text":"","turnId":"turn-1","streaming":false,"createdAt":"2026-07-03T09:02:00.000Z","updatedAt":"2026-07-03T09:02:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(14,'b35579ea-1da2-4352-b55d-e350e9f639f9','thread','thread-beds',12,'thread.turn-diff-completed','2026-07-03T09:02:00.000Z','server:checkpoint-turn-diff-complete:756cd20f-0c4a-40bd-bf05-10a37326cc78',NULL,'server:checkpoint-turn-diff-complete:756cd20f-0c4a-40bd-bf05-10a37326cc78','server','{"threadId":"thread-beds","turnId":"turn-1","checkpointTurnCount":1,"checkpointRef":"refs/threadlines/checkpoints/dGhyZWFkLWJlZHM/turn/1","status":"ready","files":[],"assistantMessageId":"assistant:thread-beds-0-reply","completedAt":"2026-07-03T09:02:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(15,'fd0e081d-24d8-490e-bc82-76774ebdda14','thread','thread-beds',13,'thread.activity-appended','2026-07-03T09:02:00.000Z','server:checkpoint-captured-activity:7ac94054-3c62-4373-bf47-3259275c4447',NULL,'server:checkpoint-captured-activity:7ac94054-3c62-4373-bf47-3259275c4447','server','{"threadId":"thread-beds","activity":{"id":"29842f80-83d3-4e34-9299-e7ef2d707520","tone":"info","kind":"checkpoint.captured","summary":"Checkpoint captured","payload":{"turnCount":1,"status":"ready"},"turnId":"turn-1","createdAt":"2026-07-03T09:02:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(16,'feb8e676-a001-45e8-8ab1-86a5ee69f44d','thread','thread-beds',14,'thread.message-sent','2026-07-03T09:03:00.000Z','old-turn-thread-beds-1',NULL,'old-turn-thread-beds-1','client','{"threadId":"thread-beds","messageId":"old-message-thread-beds-1","role":"user","text":"Put tomatoes there.","attachments":[],"turnId":null,"streaming":false,"createdAt":"2026-07-03T09:03:00.000Z","updatedAt":"2026-07-03T09:03:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(17,'33778987-21a8-4eb7-8305-f4b980ac954c','thread','thread-beds',15,'thread.session-set','2026-07-03T09:03:00.000Z','old-turn-thread-beds-1','feb8e676-a001-45e8-8ab1-86a5ee69f44d','old-turn-thread-beds-1','client','{"threadId":"thread-beds","session":{"threadId":"thread-beds","status":"starting","providerName":"codex","providerInstanceId":"codex","providerSessionId":null,"providerThreadId":null,"runtimeMode":"approval-required","activeTurnId":null,"lastError":null,"updatedAt":"2026-07-03T09:03:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(18,'0ca2bd6d-f150-4b2b-bc29-f6e25ae11ec5','thread','thread-beds',16,'thread.turn-start-requested','2026-07-03T09:03:00.000Z','old-turn-thread-beds-1','feb8e676-a001-45e8-8ab1-86a5ee69f44d','old-turn-thread-beds-1','client','{"threadId":"thread-beds","messageId":"old-message-thread-beds-1","runtimeMode":"approval-required","interactionMode":"default","createdAt":"2026-07-03T09:03:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(19,'4a19b02a-18e7-4eaa-b0a6-77d2eb7e4c9b','thread','thread-beds',17,'thread.activity-appended','2026-07-03T09:03:00.000Z','provider:0ca2bd6d-f150-4b2b-bc29-f6e25ae11ec5:thread-turn-preparing-activity',NULL,'provider:0ca2bd6d-f150-4b2b-bc29-f6e25ae11ec5:thread-turn-preparing-activity','provider','{"threadId":"thread-beds","activity":{"id":"activity:0ca2bd6d-f150-4b2b-bc29-f6e25ae11ec5:provider-turn-preparing","tone":"info","kind":"provider.turn.preparing","summary":"Preparing provider turn","payload":{"phase":"preparing","detail":"Preparing context and provider session before handing off to the provider"},"turnId":null,"createdAt":"2026-07-03T09:03:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(20,'f40e4614-1385-4749-b2ff-0227f34156d4','thread','thread-beds',18,'thread.session-set','2026-12-23T07:16:18.176Z','server:provider-session-set:f1131c78-eab5-443f-b555-15edd420385f',NULL,'server:provider-session-set:f1131c78-eab5-443f-b555-15edd420385f','server','{"threadId":"thread-beds","session":{"threadId":"thread-beds","status":"running","providerName":"codex","providerInstanceId":"codex","providerSessionId":null,"providerThreadId":null,"runtimeMode":"approval-required","activeTurnId":"turn-2","pendingBackgroundTaskCount":0,"lastError":null,"updatedAt":"2026-12-23T07:16:18.176Z"}}','{}');
INSERT INTO orchestration_events VALUES(21,'705ff95d-12ca-40ac-be51-fbeb01f2afc8','thread','thread-beds',19,'thread.session-set','2026-07-03T09:03:00.000Z','provider:d36d875f-1125-4127-a959-2f5df70fd729:thread-session-set:cc831ab3-85e5-49c3-b969-bd408cb482a1',NULL,'provider:d36d875f-1125-4127-a959-2f5df70fd729:thread-session-set:cc831ab3-85e5-49c3-b969-bd408cb482a1','provider','{"threadId":"thread-beds","session":{"threadId":"thread-beds","status":"running","providerName":"codex","providerInstanceId":"codex","providerSessionId":null,"providerThreadId":null,"runtimeMode":"approval-required","activeTurnId":"turn-2","pendingBackgroundTaskCount":0,"lastError":null,"updatedAt":"2026-07-03T09:03:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(22,'56a1b5f6-d8ac-443f-91d7-4806fffb4fab','thread','thread-beds',20,'thread.activity-appended','2026-07-03T09:03:00.000Z','provider:d36d875f-1125-4127-a959-2f5df70fd729:thread-activity-append:75bbecd4-c004-466f-8ede-8633f24cc7f3',NULL,'provider:d36d875f-1125-4127-a959-2f5df70fd729:thread-activity-append:75bbecd4-c004-466f-8ede-8633f24cc7f3','provider','{"threadId":"thread-beds","activity":{"id":"d36d875f-1125-4127-a959-2f5df70fd729","tone":"thinking","kind":"provider.turn.started","summary":"Waiting for model response","payload":{"phase":"waiting-for-model","provider":"codex","detail":"Provider accepted the turn and is preparing a response"},"createdAt":"2026-07-03T09:03:00.000Z","turnId":"turn-2"}}','{}');
INSERT INTO orchestration_events VALUES(23,'e0f854e9-8216-4b59-843e-2163bd336bde','thread','thread-beds',21,'thread.session-set','2026-07-03T09:03:00.000Z','provider:e71b7b97-09a1-43d7-b3cf-f70715b5b3d1:thread-session-set:60228cc0-4715-4322-8b60-ef89506fc08a',NULL,'provider:e71b7b97-09a1-43d7-b3cf-f70715b5b3d1:thread-session-set:60228cc0-4715-4322-8b60-ef89506fc08a','provider','{"threadId":"thread-beds","session":{"threadId":"thread-beds","status":"ready","providerName":"codex","providerInstanceId":"codex","providerSessionId":null,"providerThreadId":null,"runtimeMode":"approval-required","activeTurnId":null,"pendingBackgroundTaskCount":0,"lastError":null,"updatedAt":"2026-07-03T09:03:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(24,'941694ea-4745-4417-87c0-47d1628ad29b','thread','thread-beds',22,'thread.message-sent','2026-07-03T09:03:00.000Z','provider:e71b7b97-09a1-43d7-b3cf-f70715b5b3d1:assistant-delta-finalize-fallback:e2c32229-ea64-478c-be95-2a781ca094ba',NULL,'provider:e71b7b97-09a1-43d7-b3cf-f70715b5b3d1:assistant-delta-finalize-fallback:e2c32229-ea64-478c-be95-2a781ca094ba','provider','{"threadId":"thread-beds","messageId":"assistant:thread-beds-1-reply","role":"assistant","text":"Done. Tomatoes go along the south wall.","turnId":"turn-2","streaming":true,"createdAt":"2026-07-03T09:03:00.000Z","updatedAt":"2026-07-03T09:03:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(25,'9be63d9d-7065-4c95-ac5b-0f3e4494559b','thread','thread-beds',23,'thread.message-sent','2026-07-03T09:03:00.000Z','provider:e71b7b97-09a1-43d7-b3cf-f70715b5b3d1:assistant-complete-finalize:255579e9-6aca-4b41-9766-94a148458b56',NULL,'provider:e71b7b97-09a1-43d7-b3cf-f70715b5b3d1:assistant-complete-finalize:255579e9-6aca-4b41-9766-94a148458b56','provider','{"threadId":"thread-beds","messageId":"assistant:thread-beds-1-reply","role":"assistant","text":"","turnId":"turn-2","streaming":false,"createdAt":"2026-07-03T09:03:00.000Z","updatedAt":"2026-07-03T09:03:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(26,'08d0bd0c-20c4-4dc0-b6d9-ec34a971bf1a','thread','thread-beds',24,'thread.turn-diff-completed','2026-07-03T09:03:00.000Z','server:checkpoint-turn-diff-complete:ef0a02b3-2fc7-4f54-a6ad-d43b4f5fc35a',NULL,'server:checkpoint-turn-diff-complete:ef0a02b3-2fc7-4f54-a6ad-d43b4f5fc35a','server','{"threadId":"thread-beds","turnId":"turn-2","checkpointTurnCount":2,"checkpointRef":"refs/threadlines/checkpoints/dGhyZWFkLWJlZHM/turn/2","status":"ready","files":[],"assistantMessageId":"assistant:thread-beds-1-reply","completedAt":"2026-07-03T09:03:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(27,'213d2210-8f28-435e-8c19-5964a55cb673','thread','thread-beds',25,'thread.activity-appended','2026-07-03T09:03:00.000Z','server:checkpoint-captured-activity:b7e264d5-a109-4a01-af0b-3f9e05ba2502',NULL,'server:checkpoint-captured-activity:b7e264d5-a109-4a01-af0b-3f9e05ba2502','server','{"threadId":"thread-beds","activity":{"id":"17b37a62-91b4-427f-845e-20c4d889971c","tone":"info","kind":"checkpoint.captured","summary":"Checkpoint captured","payload":{"turnCount":2,"status":"ready"},"turnId":"turn-2","createdAt":"2026-07-03T09:03:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(28,'ae2d7aae-5e0b-48fd-9406-cfa239b94b3e','thread','thread-seeds',0,'thread.created','2026-07-03T09:10:00.000Z','old-create-thread-seeds',NULL,'old-create-thread-seeds','client','{"threadId":"thread-seeds","projectId":"project-garden","title":"Old seed list","modelSelection":{"instanceId":"codex","model":"gpt-5.4"},"runtimeMode":"approval-required","interactionMode":"default","branch":null,"worktreePath":null,"createdAt":"2026-07-03T09:10:00.000Z","updatedAt":"2026-07-03T09:10:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(29,'9d661bc4-b14a-4002-93c6-1ba97fe8733c','thread','thread-seeds',1,'thread.message-sent','2026-07-03T09:11:00.000Z','old-turn-thread-seeds-0',NULL,'old-turn-thread-seeds-0','client','{"threadId":"thread-seeds","messageId":"old-message-thread-seeds-0","role":"user","text":"List last year''s seeds.","attachments":[],"turnId":null,"streaming":false,"createdAt":"2026-07-03T09:11:00.000Z","updatedAt":"2026-07-03T09:11:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(30,'c925ba5a-eaa4-4e7a-ab27-38ce7ca39353','thread','thread-seeds',2,'thread.session-set','2026-07-03T09:11:00.000Z','old-turn-thread-seeds-0','9d661bc4-b14a-4002-93c6-1ba97fe8733c','old-turn-thread-seeds-0','client','{"threadId":"thread-seeds","session":{"threadId":"thread-seeds","status":"starting","providerName":null,"providerInstanceId":"codex","providerSessionId":null,"providerThreadId":null,"runtimeMode":"approval-required","activeTurnId":null,"lastError":null,"updatedAt":"2026-07-03T09:11:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(31,'4faa560d-82fa-411c-94a9-36849c250ef8','thread','thread-seeds',3,'thread.turn-start-requested','2026-07-03T09:11:00.000Z','old-turn-thread-seeds-0','9d661bc4-b14a-4002-93c6-1ba97fe8733c','old-turn-thread-seeds-0','client','{"threadId":"thread-seeds","messageId":"old-message-thread-seeds-0","runtimeMode":"approval-required","interactionMode":"default","createdAt":"2026-07-03T09:11:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(32,'ec6f833e-a63b-40d1-b4b9-98d933a73bc6','thread','thread-seeds',4,'thread.activity-appended','2026-07-03T09:11:00.000Z','provider:4faa560d-82fa-411c-94a9-36849c250ef8:thread-turn-preparing-activity',NULL,'provider:4faa560d-82fa-411c-94a9-36849c250ef8:thread-turn-preparing-activity','provider','{"threadId":"thread-seeds","activity":{"id":"activity:4faa560d-82fa-411c-94a9-36849c250ef8:provider-turn-preparing","tone":"info","kind":"provider.turn.preparing","summary":"Preparing provider turn","payload":{"phase":"preparing","detail":"Preparing context and provider session before handing off to the provider"},"turnId":null,"createdAt":"2026-07-03T09:11:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(33,'66562c0f-945d-410c-b64d-6dbaa8a57ed4','thread','thread-seeds',5,'thread.session-set','2026-07-03T09:11:00.000Z','server:provider-session-set:53841334-d66d-44e2-a182-d443ba1fb610',NULL,'server:provider-session-set:53841334-d66d-44e2-a182-d443ba1fb610','server','{"threadId":"thread-seeds","session":{"threadId":"thread-seeds","status":"starting","providerName":"codex","providerInstanceId":"codex","runtimeMode":"approval-required","activeTurnId":null,"lastError":null,"updatedAt":"2026-07-03T09:11:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(34,'c8e9b82f-fdd7-438c-ac57-590992252dd4','thread','thread-seeds',6,'thread.session-set','2026-12-23T07:16:18.622Z','server:provider-session-set:d5cdb80c-3d19-4519-b7dd-f9e5591dda5a',NULL,'server:provider-session-set:d5cdb80c-3d19-4519-b7dd-f9e5591dda5a','server','{"threadId":"thread-seeds","session":{"threadId":"thread-seeds","status":"running","providerName":"codex","providerInstanceId":"codex","providerSessionId":null,"providerThreadId":null,"runtimeMode":"approval-required","activeTurnId":"turn-1","pendingBackgroundTaskCount":0,"lastError":null,"updatedAt":"2026-12-23T07:16:18.622Z"}}','{}');
INSERT INTO orchestration_events VALUES(35,'cd9a3949-65be-4a7e-8241-7cec678873c1','thread','thread-seeds',7,'thread.session-set','2026-07-03T09:11:00.000Z','provider:278f5b29-c165-4d81-95ef-77ff2b3da5b7:thread-session-set:3f2dc0a9-6337-424b-9b80-eb3f36e651bb',NULL,'provider:278f5b29-c165-4d81-95ef-77ff2b3da5b7:thread-session-set:3f2dc0a9-6337-424b-9b80-eb3f36e651bb','provider','{"threadId":"thread-seeds","session":{"threadId":"thread-seeds","status":"running","providerName":"codex","providerInstanceId":"codex","providerSessionId":null,"providerThreadId":null,"runtimeMode":"approval-required","activeTurnId":"turn-1","pendingBackgroundTaskCount":0,"lastError":null,"updatedAt":"2026-07-03T09:11:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(36,'fb195b69-17b8-49ab-8a25-fb92d06bebad','thread','thread-seeds',8,'thread.activity-appended','2026-07-03T09:11:00.000Z','provider:278f5b29-c165-4d81-95ef-77ff2b3da5b7:thread-activity-append:21acb609-4dca-4ddf-9ffd-96e11beb84e5',NULL,'provider:278f5b29-c165-4d81-95ef-77ff2b3da5b7:thread-activity-append:21acb609-4dca-4ddf-9ffd-96e11beb84e5','provider','{"threadId":"thread-seeds","activity":{"id":"278f5b29-c165-4d81-95ef-77ff2b3da5b7","tone":"thinking","kind":"provider.turn.started","summary":"Waiting for model response","payload":{"phase":"waiting-for-model","provider":"codex","detail":"Provider accepted the turn and is preparing a response"},"createdAt":"2026-07-03T09:11:00.000Z","turnId":"turn-1"}}','{}');
INSERT INTO orchestration_events VALUES(37,'ad8a9cd6-48fd-47c4-b5d7-cc41d86256a2','thread','thread-seeds',9,'thread.session-set','2026-07-03T09:11:00.000Z','provider:b53d4d21-2da9-4389-8da1-afedad5fd153:thread-session-set:fae7a6dc-2b27-434e-9355-e17b23594cd8',NULL,'provider:b53d4d21-2da9-4389-8da1-afedad5fd153:thread-session-set:fae7a6dc-2b27-434e-9355-e17b23594cd8','provider','{"threadId":"thread-seeds","session":{"threadId":"thread-seeds","status":"ready","providerName":"codex","providerInstanceId":"codex","providerSessionId":null,"providerThreadId":null,"runtimeMode":"approval-required","activeTurnId":null,"pendingBackgroundTaskCount":0,"lastError":null,"updatedAt":"2026-07-03T09:11:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(38,'c2ad41ca-c7f3-40c6-8330-f574c97d014a','thread','thread-seeds',10,'thread.message-sent','2026-07-03T09:11:00.000Z','provider:b53d4d21-2da9-4389-8da1-afedad5fd153:assistant-delta-finalize-fallback:56d91ea8-3ec1-44f7-a8b4-52bd06e48594',NULL,'provider:b53d4d21-2da9-4389-8da1-afedad5fd153:assistant-delta-finalize-fallback:56d91ea8-3ec1-44f7-a8b4-52bd06e48594','provider','{"threadId":"thread-seeds","messageId":"assistant:thread-seeds-0-reply","role":"assistant","text":"Beans, kale and squash.","turnId":"turn-1","streaming":true,"createdAt":"2026-07-03T09:11:00.000Z","updatedAt":"2026-07-03T09:11:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(39,'0b21a0b3-fcaa-45ea-a901-2c14106c765f','thread','thread-seeds',11,'thread.message-sent','2026-07-03T09:11:00.000Z','provider:b53d4d21-2da9-4389-8da1-afedad5fd153:assistant-complete-finalize:ee412e4e-fa15-4fc5-b5b6-c81b24399595',NULL,'provider:b53d4d21-2da9-4389-8da1-afedad5fd153:assistant-complete-finalize:ee412e4e-fa15-4fc5-b5b6-c81b24399595','provider','{"threadId":"thread-seeds","messageId":"assistant:thread-seeds-0-reply","role":"assistant","text":"","turnId":"turn-1","streaming":false,"createdAt":"2026-07-03T09:11:00.000Z","updatedAt":"2026-07-03T09:11:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(40,'18e2dc4a-1105-4f42-ab7c-27bab3b5f5c3','thread','thread-seeds',12,'thread.turn-diff-completed','2026-07-03T09:11:00.000Z','server:checkpoint-turn-diff-complete:9d42b46c-8d44-4fa0-ab9d-dc0cca9d93db',NULL,'server:checkpoint-turn-diff-complete:9d42b46c-8d44-4fa0-ab9d-dc0cca9d93db','server','{"threadId":"thread-seeds","turnId":"turn-1","checkpointTurnCount":1,"checkpointRef":"refs/threadlines/checkpoints/dGhyZWFkLXNlZWRz/turn/1","status":"ready","files":[],"assistantMessageId":"assistant:thread-seeds-0-reply","completedAt":"2026-07-03T09:11:00.000Z"}','{}');
INSERT INTO orchestration_events VALUES(41,'7d628494-a30c-448c-8494-df18c1b91d29','thread','thread-seeds',13,'thread.activity-appended','2026-07-03T09:11:00.000Z','server:checkpoint-captured-activity:d34152a9-da37-4a0d-ac85-31f5f5951eae',NULL,'server:checkpoint-captured-activity:d34152a9-da37-4a0d-ac85-31f5f5951eae','server','{"threadId":"thread-seeds","activity":{"id":"be89139b-8387-45df-ab13-85832e0f6f42","tone":"info","kind":"checkpoint.captured","summary":"Checkpoint captured","payload":{"turnCount":1,"status":"ready"},"turnId":"turn-1","createdAt":"2026-07-03T09:11:00.000Z"}}','{}');
INSERT INTO orchestration_events VALUES(42,'875f8fd1-052d-458f-bc82-9ce55b0438d3','thread','thread-seeds',14,'thread.archived','2026-12-23T07:16:19.041Z','old-archive',NULL,'old-archive','client','{"threadId":"thread-seeds","archivedAt":"2026-12-23T07:16:19.041Z","updatedAt":"2026-12-23T07:16:19.041Z"}','{}');
CREATE TABLE orchestration_command_receipts (
      command_id TEXT PRIMARY KEY,
      aggregate_kind TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      accepted_at TEXT NOT NULL,
      result_sequence INTEGER NOT NULL,
      status TEXT NOT NULL,
      error TEXT
    );
INSERT INTO orchestration_command_receipts VALUES('old-project','project','project-garden','2026-07-03T09:00:00.000Z',1,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('old-create-thread-beds','thread','thread-beds','2026-07-03T09:01:00.000Z',2,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('old-turn-thread-beds-0','thread','thread-beds','2026-07-03T09:02:00.000Z',5,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:863ca51a-806b-4658-af7b-1556849f2d79:thread-turn-preparing-activity','thread','thread-beds','2026-07-03T09:02:00.000Z',6,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('server:provider-session-set:271c8451-2837-4bf8-8f39-97e7eea8825f','thread','thread-beds','2026-07-03T09:02:00.000Z',7,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('server:provider-session-set:fbd92065-d7f9-44d3-b5a6-a923632c449c','thread','thread-beds','2026-12-23T07:16:17.820Z',8,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:33bdeba5-6d73-45cd-b149-595d1103f5e1:thread-session-set:ecfdef50-5da6-427a-a0d5-cc8f4ece351b','thread','thread-beds','2026-07-03T09:02:00.000Z',9,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:33bdeba5-6d73-45cd-b149-595d1103f5e1:thread-activity-append:9c13861b-3b26-48ea-aa41-8e6dc8640c56','thread','thread-beds','2026-07-03T09:02:00.000Z',10,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:8317cdc9-9b0f-49ef-9739-b941fd259b2b:thread-session-set:2edca998-7d62-4c84-a59c-4e88424fb94f','thread','thread-beds','2026-07-03T09:02:00.000Z',11,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:8317cdc9-9b0f-49ef-9739-b941fd259b2b:assistant-delta-finalize-fallback:06e9f2ee-f634-476a-b854-42420a71efc1','thread','thread-beds','2026-07-03T09:02:00.000Z',12,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:8317cdc9-9b0f-49ef-9739-b941fd259b2b:assistant-complete-finalize:a42f9a20-467c-4b94-b404-a47a85613e98','thread','thread-beds','2026-07-03T09:02:00.000Z',13,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('server:checkpoint-turn-diff-complete:756cd20f-0c4a-40bd-bf05-10a37326cc78','thread','thread-beds','2026-07-03T09:02:00.000Z',14,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('server:checkpoint-captured-activity:7ac94054-3c62-4373-bf47-3259275c4447','thread','thread-beds','2026-07-03T09:02:00.000Z',15,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('old-turn-thread-beds-1','thread','thread-beds','2026-07-03T09:03:00.000Z',18,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:0ca2bd6d-f150-4b2b-bc29-f6e25ae11ec5:thread-turn-preparing-activity','thread','thread-beds','2026-07-03T09:03:00.000Z',19,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('server:provider-session-set:f1131c78-eab5-443f-b555-15edd420385f','thread','thread-beds','2026-12-23T07:16:18.176Z',20,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:d36d875f-1125-4127-a959-2f5df70fd729:thread-session-set:cc831ab3-85e5-49c3-b969-bd408cb482a1','thread','thread-beds','2026-07-03T09:03:00.000Z',21,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:d36d875f-1125-4127-a959-2f5df70fd729:thread-activity-append:75bbecd4-c004-466f-8ede-8633f24cc7f3','thread','thread-beds','2026-07-03T09:03:00.000Z',22,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:e71b7b97-09a1-43d7-b3cf-f70715b5b3d1:thread-session-set:60228cc0-4715-4322-8b60-ef89506fc08a','thread','thread-beds','2026-07-03T09:03:00.000Z',23,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:e71b7b97-09a1-43d7-b3cf-f70715b5b3d1:assistant-delta-finalize-fallback:e2c32229-ea64-478c-be95-2a781ca094ba','thread','thread-beds','2026-07-03T09:03:00.000Z',24,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:e71b7b97-09a1-43d7-b3cf-f70715b5b3d1:assistant-complete-finalize:255579e9-6aca-4b41-9766-94a148458b56','thread','thread-beds','2026-07-03T09:03:00.000Z',25,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('server:checkpoint-turn-diff-complete:ef0a02b3-2fc7-4f54-a6ad-d43b4f5fc35a','thread','thread-beds','2026-07-03T09:03:00.000Z',26,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('server:checkpoint-captured-activity:b7e264d5-a109-4a01-af0b-3f9e05ba2502','thread','thread-beds','2026-07-03T09:03:00.000Z',27,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('old-create-thread-seeds','thread','thread-seeds','2026-07-03T09:10:00.000Z',28,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('old-turn-thread-seeds-0','thread','thread-seeds','2026-07-03T09:11:00.000Z',31,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:4faa560d-82fa-411c-94a9-36849c250ef8:thread-turn-preparing-activity','thread','thread-seeds','2026-07-03T09:11:00.000Z',32,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('server:provider-session-set:53841334-d66d-44e2-a182-d443ba1fb610','thread','thread-seeds','2026-07-03T09:11:00.000Z',33,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('server:provider-session-set:d5cdb80c-3d19-4519-b7dd-f9e5591dda5a','thread','thread-seeds','2026-12-23T07:16:18.622Z',34,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:278f5b29-c165-4d81-95ef-77ff2b3da5b7:thread-session-set:3f2dc0a9-6337-424b-9b80-eb3f36e651bb','thread','thread-seeds','2026-07-03T09:11:00.000Z',35,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:278f5b29-c165-4d81-95ef-77ff2b3da5b7:thread-activity-append:21acb609-4dca-4ddf-9ffd-96e11beb84e5','thread','thread-seeds','2026-07-03T09:11:00.000Z',36,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:b53d4d21-2da9-4389-8da1-afedad5fd153:thread-session-set:fae7a6dc-2b27-434e-9355-e17b23594cd8','thread','thread-seeds','2026-07-03T09:11:00.000Z',37,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:b53d4d21-2da9-4389-8da1-afedad5fd153:assistant-delta-finalize-fallback:56d91ea8-3ec1-44f7-a8b4-52bd06e48594','thread','thread-seeds','2026-07-03T09:11:00.000Z',38,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('provider:b53d4d21-2da9-4389-8da1-afedad5fd153:assistant-complete-finalize:ee412e4e-fa15-4fc5-b5b6-c81b24399595','thread','thread-seeds','2026-07-03T09:11:00.000Z',39,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('server:checkpoint-turn-diff-complete:9d42b46c-8d44-4fa0-ab9d-dc0cca9d93db','thread','thread-seeds','2026-07-03T09:11:00.000Z',40,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('server:checkpoint-captured-activity:d34152a9-da37-4a0d-ac85-31f5f5951eae','thread','thread-seeds','2026-07-03T09:11:00.000Z',41,'accepted',NULL);
INSERT INTO orchestration_command_receipts VALUES('old-archive','thread','thread-seeds','2026-12-23T07:16:19.041Z',42,'accepted',NULL);
CREATE TABLE checkpoint_diff_blobs (
      thread_id TEXT NOT NULL,
      from_turn_count INTEGER NOT NULL,
      to_turn_count INTEGER NOT NULL,
      diff TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (thread_id, from_turn_count, to_turn_count)
    );
CREATE TABLE provider_session_runtime (
      thread_id TEXT PRIMARY KEY,
      provider_name TEXT NOT NULL,
      adapter_key TEXT NOT NULL,
      runtime_mode TEXT NOT NULL DEFAULT 'full-access',
      status TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      resume_cursor_json TEXT,
      runtime_payload_json TEXT
    , provider_instance_id TEXT);
INSERT INTO provider_session_runtime VALUES('thread-beds','codex','codex','approval-required','stopped','2026-12-23T07:16:19.345Z','{"threadId":"thread-beds","seed":1}','{"cwd":"{{ROOT}}/workspace","model":null,"activeTurnId":null,"lastError":null,"modelSelection":{"instanceId":"codex","model":"gpt-5.4"},"lastRuntimeEvent":"provider.stopAll","lastRuntimeEventAt":"2026-12-23T07:16:19.345Z"}','codex');
INSERT INTO provider_session_runtime VALUES('thread-seeds','codex','codex','approval-required','stopped','2026-12-23T07:16:19.346Z','{"threadId":"thread-seeds","seed":2}','{"cwd":"{{ROOT}}/workspace","model":null,"activeTurnId":null,"lastError":null,"modelSelection":{"instanceId":"codex","model":"gpt-5.4"},"lastRuntimeEvent":"provider.stopAll","lastRuntimeEventAt":"2026-12-23T07:16:19.345Z"}','codex');
CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      scripts_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    , default_model_selection_json TEXT, kind TEXT NOT NULL DEFAULT 'workspace');
INSERT INTO projection_projects VALUES('project-garden','Garden planner','{{ROOT}}/workspace','[]','2026-07-03T09:00:00.000Z','2026-07-03T09:00:00.000Z',NULL,'{"instanceId":"codex","model":"gpt-5.4"}','workspace');
CREATE TABLE projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      branch TEXT,
      worktree_path TEXT,
      latest_turn_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    , runtime_mode TEXT NOT NULL DEFAULT 'full-access', interaction_mode TEXT NOT NULL DEFAULT 'default', model_selection_json TEXT, archived_at TEXT, latest_user_message_at TEXT, pending_approval_count INTEGER NOT NULL DEFAULT 0, pending_user_input_count INTEGER NOT NULL DEFAULT 0, has_actionable_proposed_plan INTEGER NOT NULL DEFAULT 0, pinned_at TEXT);
INSERT INTO projection_threads VALUES('thread-beds','project-garden','Plan the spring beds',NULL,NULL,'turn-2','2026-07-03T09:01:00.000Z','2026-07-03T09:03:00.000Z',NULL,'approval-required','default','{"instanceId":"codex","model":"gpt-5.4"}',NULL,'2026-07-03T09:03:00.000Z',0,0,0,NULL);
INSERT INTO projection_threads VALUES('thread-seeds','project-garden','Old seed list',NULL,NULL,'turn-1','2026-07-03T09:10:00.000Z','2026-12-23T07:16:19.041Z',NULL,'approval-required','default','{"instanceId":"codex","model":"gpt-5.4"}','2026-12-23T07:16:19.041Z','2026-07-03T09:11:00.000Z',0,0,0,NULL);
CREATE TABLE projection_thread_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      is_streaming INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    , attachments_json TEXT);
INSERT INTO projection_thread_messages VALUES('old-message-thread-beds-0','thread-beds',NULL,'user','Which beds get the most sun?',0,'2026-07-03T09:02:00.000Z','2026-07-03T09:02:00.000Z','[]');
INSERT INTO projection_thread_messages VALUES('assistant:thread-beds-0-reply','thread-beds','turn-1','assistant','The two beds along the south wall.',0,'2026-07-03T09:02:00.000Z','2026-07-03T09:02:00.000Z',NULL);
INSERT INTO projection_thread_messages VALUES('old-message-thread-beds-1','thread-beds',NULL,'user','Put tomatoes there.',0,'2026-07-03T09:03:00.000Z','2026-07-03T09:03:00.000Z','[]');
INSERT INTO projection_thread_messages VALUES('assistant:thread-beds-1-reply','thread-beds','turn-2','assistant','Done. Tomatoes go along the south wall.',0,'2026-07-03T09:03:00.000Z','2026-07-03T09:03:00.000Z',NULL);
INSERT INTO projection_thread_messages VALUES('old-message-thread-seeds-0','thread-seeds',NULL,'user','List last year''s seeds.',0,'2026-07-03T09:11:00.000Z','2026-07-03T09:11:00.000Z','[]');
INSERT INTO projection_thread_messages VALUES('assistant:thread-seeds-0-reply','thread-seeds','turn-1','assistant','Beans, kale and squash.',0,'2026-07-03T09:11:00.000Z','2026-07-03T09:11:00.000Z',NULL);
CREATE TABLE projection_thread_activities (
      activity_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      tone TEXT NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    , sequence INTEGER);
INSERT INTO projection_thread_activities VALUES('activity:863ca51a-806b-4658-af7b-1556849f2d79:provider-turn-preparing','thread-beds',NULL,'info','provider.turn.preparing','Preparing provider turn','{"phase":"preparing","detail":"Preparing context and provider session before handing off to the provider"}','2026-07-03T09:02:00.000Z',NULL);
INSERT INTO projection_thread_activities VALUES('33bdeba5-6d73-45cd-b149-595d1103f5e1','thread-beds','turn-1','thinking','provider.turn.started','Waiting for model response','{"phase":"waiting-for-model","provider":"codex","detail":"Provider accepted the turn and is preparing a response"}','2026-07-03T09:02:00.000Z',NULL);
INSERT INTO projection_thread_activities VALUES('29842f80-83d3-4e34-9299-e7ef2d707520','thread-beds','turn-1','info','checkpoint.captured','Checkpoint captured','{"turnCount":1,"status":"ready"}','2026-07-03T09:02:00.000Z',NULL);
INSERT INTO projection_thread_activities VALUES('activity:0ca2bd6d-f150-4b2b-bc29-f6e25ae11ec5:provider-turn-preparing','thread-beds',NULL,'info','provider.turn.preparing','Preparing provider turn','{"phase":"preparing","detail":"Preparing context and provider session before handing off to the provider"}','2026-07-03T09:03:00.000Z',NULL);
INSERT INTO projection_thread_activities VALUES('d36d875f-1125-4127-a959-2f5df70fd729','thread-beds','turn-2','thinking','provider.turn.started','Waiting for model response','{"phase":"waiting-for-model","provider":"codex","detail":"Provider accepted the turn and is preparing a response"}','2026-07-03T09:03:00.000Z',NULL);
INSERT INTO projection_thread_activities VALUES('17b37a62-91b4-427f-845e-20c4d889971c','thread-beds','turn-2','info','checkpoint.captured','Checkpoint captured','{"turnCount":2,"status":"ready"}','2026-07-03T09:03:00.000Z',NULL);
INSERT INTO projection_thread_activities VALUES('activity:4faa560d-82fa-411c-94a9-36849c250ef8:provider-turn-preparing','thread-seeds',NULL,'info','provider.turn.preparing','Preparing provider turn','{"phase":"preparing","detail":"Preparing context and provider session before handing off to the provider"}','2026-07-03T09:11:00.000Z',NULL);
INSERT INTO projection_thread_activities VALUES('278f5b29-c165-4d81-95ef-77ff2b3da5b7','thread-seeds','turn-1','thinking','provider.turn.started','Waiting for model response','{"phase":"waiting-for-model","provider":"codex","detail":"Provider accepted the turn and is preparing a response"}','2026-07-03T09:11:00.000Z',NULL);
INSERT INTO projection_thread_activities VALUES('be89139b-8387-45df-ab13-85832e0f6f42','thread-seeds','turn-1','info','checkpoint.captured','Checkpoint captured','{"turnCount":1,"status":"ready"}','2026-07-03T09:11:00.000Z',NULL);
CREATE TABLE projection_thread_sessions (
      thread_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      provider_name TEXT,
      provider_session_id TEXT,
      provider_thread_id TEXT,
      active_turn_id TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    , runtime_mode TEXT NOT NULL DEFAULT 'full-access', provider_instance_id TEXT, pending_background_task_count INTEGER NOT NULL DEFAULT 0);
INSERT INTO projection_thread_sessions VALUES('thread-beds','ready','codex',NULL,NULL,NULL,NULL,'2026-07-03T09:03:00.000Z','approval-required','codex',0);
INSERT INTO projection_thread_sessions VALUES('thread-seeds','ready','codex',NULL,NULL,NULL,NULL,'2026-07-03T09:11:00.000Z','approval-required','codex',0);
CREATE TABLE projection_turns (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      pending_message_id TEXT,
      assistant_message_id TEXT,
      state TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      checkpoint_turn_count INTEGER,
      checkpoint_ref TEXT,
      checkpoint_status TEXT,
      checkpoint_files_json TEXT NOT NULL, source_proposed_plan_thread_id TEXT, source_proposed_plan_id TEXT,
      UNIQUE (thread_id, turn_id),
      UNIQUE (thread_id, checkpoint_turn_count)
    );
INSERT INTO projection_turns VALUES(2,'thread-beds','turn-1','old-message-thread-beds-0','assistant:thread-beds-0-reply','completed','2026-07-03T09:02:00.000Z','2026-07-03T09:02:00.000Z','2026-07-03T09:02:00.000Z',1,'refs/threadlines/checkpoints/dGhyZWFkLWJlZHM/turn/1','ready','[]',NULL,NULL);
INSERT INTO projection_turns VALUES(8,'thread-beds','turn-2','old-message-thread-beds-1','assistant:thread-beds-1-reply','completed','2026-07-03T09:03:00.000Z','2026-07-03T09:03:00.000Z','2026-07-03T09:03:00.000Z',2,'refs/threadlines/checkpoints/dGhyZWFkLWJlZHM/turn/2','ready','[]',NULL,NULL);
INSERT INTO projection_turns VALUES(14,'thread-seeds','turn-1','old-message-thread-seeds-0','assistant:thread-seeds-0-reply','completed','2026-07-03T09:11:00.000Z','2026-07-03T09:11:00.000Z','2026-07-03T09:11:00.000Z',1,'refs/threadlines/checkpoints/dGhyZWFkLXNlZWRz/turn/1','ready','[]',NULL,NULL);
CREATE TABLE projection_pending_approvals (
      request_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      status TEXT NOT NULL,
      decision TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );
CREATE TABLE projection_state (
      projector TEXT PRIMARY KEY,
      last_applied_sequence INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
INSERT INTO projection_state VALUES('projection.projects',42,'2026-12-23T07:16:19.041Z');
INSERT INTO projection_state VALUES('projection.thread-messages',42,'2026-12-23T07:16:19.041Z');
INSERT INTO projection_state VALUES('projection.thread-proposed-plans',42,'2026-12-23T07:16:19.041Z');
INSERT INTO projection_state VALUES('projection.thread-activities',42,'2026-12-23T07:16:19.041Z');
INSERT INTO projection_state VALUES('projection.thread-sessions',42,'2026-12-23T07:16:19.041Z');
INSERT INTO projection_state VALUES('projection.thread-turns',42,'2026-12-23T07:16:19.041Z');
INSERT INTO projection_state VALUES('projection.checkpoints',42,'2026-12-23T07:16:19.041Z');
INSERT INTO projection_state VALUES('projection.pending-approvals',42,'2026-12-23T07:16:19.041Z');
INSERT INTO projection_state VALUES('projection.threads',42,'2026-12-23T07:16:19.041Z');
CREATE TABLE projection_thread_proposed_plans (
      plan_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      plan_markdown TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    , implemented_at TEXT, implementation_thread_id TEXT);
CREATE TABLE auth_pairing_links (
      id TEXT PRIMARY KEY,
      credential TEXT NOT NULL UNIQUE,
      method TEXT NOT NULL,
      role TEXT NOT NULL,
      subject TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      revoked_at TEXT
    , label TEXT);
CREATE TABLE auth_sessions (
      session_id TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      role TEXT NOT NULL,
      method TEXT NOT NULL,
      issued_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    , client_label TEXT, client_ip_address TEXT, client_user_agent TEXT, client_device_type TEXT NOT NULL DEFAULT 'unknown', client_os TEXT, client_browser TEXT, last_connected_at TEXT);
ANALYZE sqlite_schema;
INSERT INTO sqlite_stat1 VALUES('projection_thread_messages','idx_projection_thread_messages_thread_created_id','6 3 2 1');
INSERT INTO sqlite_stat1 VALUES('projection_thread_messages','idx_projection_thread_messages_thread_created','6 3 2');
INSERT INTO sqlite_stat1 VALUES('projection_thread_messages','sqlite_autoindex_projection_thread_messages_1','6 1');
INSERT INTO sqlite_stat1 VALUES('projection_threads','idx_projection_threads_shell_archived','2 2 1 1 1');
INSERT INTO sqlite_stat1 VALUES('projection_threads','idx_projection_threads_shell_active','2 2 1 1 1 1');
INSERT INTO sqlite_stat1 VALUES('projection_threads','idx_projection_threads_project_deleted_created','2 2 2 1');
INSERT INTO sqlite_stat1 VALUES('projection_threads','idx_projection_threads_project_archived_at','2 2 1');
INSERT INTO sqlite_stat1 VALUES('projection_threads','idx_projection_threads_project_id','2 2');
INSERT INTO sqlite_stat1 VALUES('projection_threads','sqlite_autoindex_projection_threads_1','2 1');
INSERT INTO sqlite_stat1 VALUES('projection_projects','idx_projection_projects_workspace_root_deleted_at','1 1 1');
INSERT INTO sqlite_stat1 VALUES('projection_projects','idx_projection_projects_updated_at','1 1');
INSERT INTO sqlite_stat1 VALUES('projection_projects','sqlite_autoindex_projection_projects_1','1 1');
INSERT INTO sqlite_stat1 VALUES('provider_session_runtime','idx_provider_session_runtime_instance','2 2');
INSERT INTO sqlite_stat1 VALUES('provider_session_runtime','idx_provider_session_runtime_provider','2 2');
INSERT INTO sqlite_stat1 VALUES('provider_session_runtime','idx_provider_session_runtime_status','2 2');
INSERT INTO sqlite_stat1 VALUES('provider_session_runtime','sqlite_autoindex_provider_session_runtime_1','2 1');
INSERT INTO sqlite_stat1 VALUES('orchestration_command_receipts','idx_orch_command_receipts_accepted_at','36 4');
INSERT INTO sqlite_stat1 VALUES('orchestration_command_receipts','idx_orch_command_receipts_sequence','36 1');
INSERT INTO sqlite_stat1 VALUES('orchestration_command_receipts','idx_orch_command_receipts_aggregate','36 18 12');
INSERT INTO sqlite_stat1 VALUES('orchestration_command_receipts','sqlite_autoindex_orchestration_command_receipts_1','36 1');
INSERT INTO sqlite_stat1 VALUES('projection_state','sqlite_autoindex_projection_state_1','9 1');
INSERT INTO sqlite_stat1 VALUES('projection_turns','idx_projection_turns_thread_checkpoint_completed','3 2 1 1');
INSERT INTO sqlite_stat1 VALUES('projection_turns','idx_projection_turns_thread_requested','3 2 1');
INSERT INTO sqlite_stat1 VALUES('projection_turns','sqlite_autoindex_projection_turns_2','3 2 1');
INSERT INTO sqlite_stat1 VALUES('projection_turns','sqlite_autoindex_projection_turns_1','3 2 1');
INSERT INTO sqlite_stat1 VALUES('projection_thread_activities','idx_projection_thread_activities_thread_sequence_created_id','9 5 5 3 1');
INSERT INTO sqlite_stat1 VALUES('projection_thread_activities','idx_projection_thread_activities_thread_sequence','9 5 5');
INSERT INTO sqlite_stat1 VALUES('projection_thread_activities','idx_projection_thread_activities_thread_created','9 5 3');
INSERT INTO sqlite_stat1 VALUES('projection_thread_activities','sqlite_autoindex_projection_thread_activities_1','9 1');
INSERT INTO sqlite_stat1 VALUES('orchestration_events','idx_orch_events_correlation_id','42 2');
INSERT INTO sqlite_stat1 VALUES('orchestration_events','idx_orch_events_command_id','42 2');
INSERT INTO sqlite_stat1 VALUES('orchestration_events','idx_orch_events_stream_sequence','42 21 14 1');
INSERT INTO sqlite_stat1 VALUES('orchestration_events','idx_orch_events_stream_version','42 21 14 1');
INSERT INTO sqlite_stat1 VALUES('orchestration_events','sqlite_autoindex_orchestration_events_1','42 1');
INSERT INTO sqlite_stat1 VALUES('projection_thread_sessions','idx_projection_thread_sessions_instance','2 2');
INSERT INTO sqlite_stat1 VALUES('projection_thread_sessions','idx_projection_thread_sessions_provider_session','2 2');
INSERT INTO sqlite_stat1 VALUES('projection_thread_sessions','sqlite_autoindex_projection_thread_sessions_1','2 1');
ANALYZE sqlite_schema;
DELETE FROM sqlite_sequence;
INSERT INTO sqlite_sequence VALUES('orchestration_events',42);
INSERT INTO sqlite_sequence VALUES('projection_turns',18);
CREATE UNIQUE INDEX idx_orch_events_stream_version
    ON orchestration_events(aggregate_kind, stream_id, stream_version)
  ;
CREATE INDEX idx_orch_events_stream_sequence
    ON orchestration_events(aggregate_kind, stream_id, sequence)
  ;
CREATE INDEX idx_orch_events_command_id
    ON orchestration_events(command_id)
  ;
CREATE INDEX idx_orch_events_correlation_id
    ON orchestration_events(correlation_id)
  ;
CREATE INDEX idx_orch_command_receipts_aggregate
    ON orchestration_command_receipts(aggregate_kind, aggregate_id)
  ;
CREATE INDEX idx_orch_command_receipts_sequence
    ON orchestration_command_receipts(result_sequence)
  ;
CREATE INDEX idx_checkpoint_diff_blobs_thread_to_turn
    ON checkpoint_diff_blobs(thread_id, to_turn_count)
  ;
CREATE INDEX idx_provider_session_runtime_status
    ON provider_session_runtime(status)
  ;
CREATE INDEX idx_provider_session_runtime_provider
    ON provider_session_runtime(provider_name)
  ;
CREATE INDEX idx_projection_projects_updated_at
    ON projection_projects(updated_at)
  ;
CREATE INDEX idx_projection_threads_project_id
    ON projection_threads(project_id)
  ;
CREATE INDEX idx_projection_thread_messages_thread_created
    ON projection_thread_messages(thread_id, created_at)
  ;
CREATE INDEX idx_projection_thread_activities_thread_created
    ON projection_thread_activities(thread_id, created_at)
  ;
CREATE INDEX idx_projection_thread_sessions_provider_session
    ON projection_thread_sessions(provider_session_id)
  ;
CREATE INDEX idx_projection_turns_thread_requested
    ON projection_turns(thread_id, requested_at)
  ;
CREATE INDEX idx_projection_turns_thread_checkpoint_completed
    ON projection_turns(thread_id, checkpoint_turn_count, completed_at)
  ;
CREATE INDEX idx_projection_pending_approvals_thread_status
    ON projection_pending_approvals(thread_id, status)
  ;
CREATE INDEX idx_projection_thread_activities_thread_sequence
    ON projection_thread_activities(thread_id, sequence)
  ;
CREATE INDEX idx_projection_thread_proposed_plans_thread_created
    ON projection_thread_proposed_plans(thread_id, created_at)
  ;
CREATE INDEX idx_projection_threads_project_archived_at
    ON projection_threads(project_id, archived_at)
  ;
CREATE INDEX idx_projection_projects_workspace_root_deleted_at
    ON projection_projects(workspace_root, deleted_at)
  ;
CREATE INDEX idx_projection_threads_project_deleted_created
    ON projection_threads(project_id, deleted_at, created_at)
  ;
CREATE INDEX idx_auth_pairing_links_active
    ON auth_pairing_links(revoked_at, consumed_at, expires_at)
  ;
CREATE INDEX idx_auth_sessions_active
    ON auth_sessions(revoked_at, expires_at, issued_at)
  ;
CREATE INDEX idx_provider_session_runtime_instance
    ON provider_session_runtime(provider_instance_id)
  ;
CREATE INDEX idx_projection_thread_sessions_instance
    ON projection_thread_sessions(provider_instance_id)
  ;
CREATE INDEX idx_projection_thread_activities_thread_sequence_created_id
    ON projection_thread_activities(thread_id, sequence, created_at, activity_id)
  ;
CREATE INDEX idx_projection_thread_messages_thread_created_id
    ON projection_thread_messages(thread_id, created_at, message_id)
  ;
CREATE INDEX idx_projection_threads_shell_active
    ON projection_threads(deleted_at, archived_at, project_id, created_at, thread_id)
  ;
CREATE INDEX idx_projection_threads_shell_archived
    ON projection_threads(deleted_at, archived_at, project_id, thread_id)
  ;
CREATE INDEX idx_orch_command_receipts_accepted_at
    ON orchestration_command_receipts(accepted_at)
  ;
COMMIT;
