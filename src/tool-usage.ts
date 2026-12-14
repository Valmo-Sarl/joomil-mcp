type Protocol = "session" | "stateless";
type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown> };

/** Only fixed tool names, protocol labels, and outcomes reach Analytics Engine. */
export async function measureToolCall<T extends ToolResult>(
  usage: AnalyticsEngineDataset | undefined,
  protocol: Protocol,
  tool: string,
  call: () => Promise<T>,
): Promise<T> {
  let outcome = "error";
  try {
    const result = await call();
    if (!result.isError) {
      const listings = result.structuredContent?.results;
      outcome = tool === "search_classifieds" && Array.isArray(listings) && listings.length === 0
        ? "empty" : "success";
    }
    return result;
  } finally {
    // Analytics failures must not replace an MCP result or error.
    try {
      usage?.writeDataPoint({ indexes: ["joomil-mcp"], blobs: [tool, protocol, outcome] });
    } catch {
      // Usage measurement is best-effort.
    }
  }
}
