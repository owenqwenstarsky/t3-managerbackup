/** An error whose message is already written for the agent and can be shown as is. */
export class ToolError extends Error {
  override name = "ToolError";
}
