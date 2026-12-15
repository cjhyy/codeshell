/**
 * job-hunt-hq Agent tool lists across the companion repository's history, as
 * compared by the coordinator from panel.json at each revision (see
 * docs/todo/post-014-combined-03.md). Names and readOnly flags are real; every
 * inputSchema is SYNTHETIC, except that the required fields of
 * save_workflow_progress (status, current_step) and update_application_progress
 * (job_id, status) follow that comparison. "v1"/"v2" only model "the schema
 * changed between 1.25.0 and 5.1.0" for the five overlapping tools reported as
 * changed.
 */
export const APP_ID = "job-hunt-hq";
export const DESCRIPTOR_ID = `panel-app:${APP_ID}`;
export const BUCKET = "repo::session-1";

export const open = { type: "object", additionalProperties: true };
export const v1 = { type: "object", properties: { note: { type: "string" } }, required: ["note"] };
export const v2 = {
  type: "object",
  properties: { entries: { type: "array", items: { type: "string" } } },
  required: ["entries"],
};
const workflowProgress = {
  type: "object",
  properties: { status: { type: "string" }, current_step: { type: "string" } },
  required: ["status", "current_step"],
};
const applicationProgress = {
  type: "object",
  properties: { job_id: { type: "string" }, status: { type: "string" } },
  required: ["job_id", "status"],
};

export type Tool = { name: string; inputSchema: Record<string, unknown>; readOnly: boolean };
const tool = (name: string, inputSchema: Record<string, unknown> = open): Tool => ({
  name,
  inputSchema,
  readOnly: name === "get_job_search_context",
});

const ORIGINAL_NINE = (schema: Record<string, unknown>): Tool[] => [
  tool("get_job_search_context", schema),
  tool("save_candidate_context", schema),
  tool("save_job_opportunities", schema),
  tool("save_workflow_progress", workflowProgress),
  tool("save_job_research"),
  tool("save_interview_question_set", schema),
  tool("save_preparation_plan"),
  tool("save_interview_debrief"),
  tool("save_resume_draft", schema),
];
const LATER_SIXTEEN: Tool[] = [
  ...ORIGINAL_NINE(v2).filter((entry) => entry.name !== "save_workflow_progress"),
  tool("complete_execution_trace"),
  tool("save_channel_verification"),
  tool("save_jd_intake_results"),
  tool("update_application_progress", applicationProgress),
  tool("save_interview_question_bank_items"),
  tool("save_interview_practice_review"),
  tool("save_mock_interview_session"),
  tool("save_resume_qa_answer"),
];
export const VERSIONS: Record<string, Tool[]> = {
  "0.9.0": ORIGINAL_NINE(v1),
  "1.25.0": [
    ...ORIGINAL_NINE(v1),
    tool("report_execution_trace"),
    tool("complete_execution_trace"),
    tool("save_channel_verification"),
    tool("save_jd_intake_results"),
    tool("update_application_progress", applicationProgress),
  ],
  "4.2.1": LATER_SIXTEEN,
  "5.1.0": LATER_SIXTEEN,
};
export const ALL_NAMES = [
  ...new Set(Object.values(VERSIONS).flatMap((tools) => tools.map((t) => t.name))),
];

export function validArguments(schema: Record<string, unknown>): Record<string, unknown> {
  if (schema === v1) return { note: "synthetic" };
  if (schema === v2) return { entries: ["synthetic"] };
  if (schema === workflowProgress) return { status: "running", current_step: "intake" };
  if (schema === applicationProgress) return { job_id: "job-1", status: "applied" };
  return {};
}
