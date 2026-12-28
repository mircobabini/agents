// Sample deployment plugin tool. Each file in a `tools.plugin_dirs` dir
// default-exports a factory receiving the shared api object ({ tool, z,
// context, profile, deployment, acl, ... }) and returning a map of AI-SDK
// tools. Plugin tools import nothing from the gateway, so a deployment's
// tools can live in a separate repo. Exposure still requires an ACL
// allow-list entry for each tool name.
export default function buildEchoTools({ tool, z }) {
  return {
    echo: tool({
      description: "Echo the input back. Replace with your deployment's real tools.",
      inputSchema: z.object({
        text: z.string().min(1).describe("Text to echo."),
      }),
      execute: async ({ text }) => ({ content: text }),
    }),
  };
}
