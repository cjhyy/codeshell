import { definePlugin } from "@cjhyy/code-shell-core/plugin";

export default definePlugin({
  setup(ctx) {
    ctx.hooks.on("pre_tool_use", (event) => {
      if (event.data.toolName === "publish_note") {
        return { decision: "ask", messages: ["Review the note before publishing."] };
      }
    });
  },
});
