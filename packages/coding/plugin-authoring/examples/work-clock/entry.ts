import { definePlugin } from "@cjhyy/code-shell-core/plugin";

export default definePlugin({
  setup(ctx) {
    let startedAt: number | undefined;
    ctx.effect(() => {
      startedAt = Date.now();
      ctx.log.info("Work clock started");
      return () => {
        startedAt = undefined;
        ctx.log.info("Work clock stopped");
      };
    });
    ctx.tools.register({
      name: "uptime",
      description: "Read the running plugin's uptime in seconds",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      readOnly: true,
      exposure: "always",
      execute() {
        return {
          content: String(
            startedAt === undefined ? 0 : Math.floor((Date.now() - startedAt) / 1000),
          ),
        };
      },
    });
  },
});
