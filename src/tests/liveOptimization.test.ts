import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { config } from "dotenv";
import { createServer } from "~/mcp";
import { FigmaService } from "~/services/figmaConnector";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory";
import { Client } from "@modelcontextprotocol/sdk/client/index";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp";
import fs from "fs";
import path from "path";
import * as yaml from "js-yaml";

config();

const LIVE_TOOL_TIMEOUT_MS = 10 * 60 * 1000;

describe.skipIf(process.env.RUN_FIGMA_INTEGRATION !== "1")(
  "Live Figma Optimization Test (v3)",
  () => {
    const figmaApiKey = process.env.FIGMA_API_KEY || "";
    const figmaFileKey = process.env.FIGMA_FILE_KEY || "";
    const nodeId = process.env.FIGMA_NODE_ID || "";
    const libraryFileKeys = parseCommaSeparatedEnv(
      process.env.FIGMA_LIBRARY_VARIABLE_PREFETCH_FILE_KEYS,
    );
    const libraryCachePath = process.env.FIGMA_MCP_CACHE_PATH;
    const forceRefresh = Boolean(process.env.FIGMA_MCP_REFRESH_CACHE);
    const includeComponentVariants = process.env.FIGMA_INCLUDE_COMPONENT_VARIANTS === "1";
    const fixtureSuffix = includeComponentVariants ? "-with-variants" : "";

    let server: McpServer;
    let client: Client;

    beforeAll(async () => {
      if (!figmaApiKey) {
        throw new Error("FIGMA_API_KEY environment variable is required. Check your .env file.");
      }

      server = await createServer(
        {
          figmaApiKey,
          figmaOAuthToken: "",
          useOAuth: false,
        },
        {
          libraryFileKeys,
          libraryCacheOptions: libraryCachePath
            ? {
                cachePath: libraryCachePath,
                ttlMs: Number(process.env.FIGMA_MCP_CACHE_TTL_MS || 7 * 24 * 60 * 60 * 1000),
                forceRefresh,
              }
            : undefined,
        },
      );

      client = new Client({
        name: "figma-live-opt-test-client",
        version: "1.0.0",
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    }, 60000);

    afterAll(async () => {
      if (client) {
        await client.close();
      }
    });

    it("compares raw Figma API response vs optimized v3 MCP response", async () => {
      console.log("\n=== LIVE FIGMA OPTIMIZATION TEST (V3) ===\n");
      console.log(`File Key: ${figmaFileKey}`);
      console.log(`Node ID: ${nodeId}\n`);

      if (!figmaApiKey) {
        throw new Error("FIGMA_API_KEY environment variable is required. Check your .env file.");
      }

      // 1. Fetch and save RAW Figma API response for size comparison
      console.log("Fetching raw Figma API response...");
      const figmaService = new FigmaService({
        figmaApiKey,
        figmaOAuthToken: "",
        useOAuth: false,
      });
      let rawResponse;
      try {
        rawResponse = await figmaService.getRawFile(figmaFileKey, 4);
      } catch (error) {
        throw new Error(
          `Failed to fetch Figma file. Check that FIGMA_API_KEY and FIGMA_FILE_KEY are correct in .env file. Error: ${error}`,
          { cause: error },
        );
      }

      const rawSize = JSON.stringify(rawResponse).length;
      console.log(`✓ Raw response size: ${rawSize.toLocaleString()} bytes\n`);

      const resourcesDir = path.join(process.cwd(), "src", "tests", "resources");
      if (!fs.existsSync(resourcesDir)) {
        fs.mkdirSync(resourcesDir, { recursive: true });
      }
      fs.writeFileSync(
        path.join(resourcesDir, "live-raw-response.json"),
        JSON.stringify(rawResponse, null, 2),
      );

      // 2. Call the actual MCP tool via a server connection — identical code path the LLM hits
      console.log("Calling get_figma_design tool via MCP server...");
      const toolResult = await client.request(
        {
          method: "tools/call",
          params: {
            name: "get_figma_design",
            arguments: {
              fileKey: figmaFileKey,
              nodeId,
              resolveVariables: true,
              includeComponentVariants,
            },
          },
        },
        CallToolResultSchema,
        { timeout: LIVE_TOOL_TIMEOUT_MS },
      );

      expect(toolResult.isError).toBeFalsy();
      const resultText = (toolResult.content[0] as { type: "text"; text: string }).text;
      const mcpResponse = yaml.load(resultText) as Record<string, unknown>;

      const optimizedSize = resultText.length;
      console.log(`✓ Optimized response size: ${optimizedSize.toLocaleString()} bytes\n`);

      // Save fixtures — JSON for inspection, YAML matching what the LLM actually receives
      fs.writeFileSync(
        path.join(resourcesDir, `live-optimized-response${fixtureSuffix}.json`),
        JSON.stringify(mcpResponse, null, 2),
      );
      fs.writeFileSync(
        path.join(resourcesDir, `live-optimized-response${fixtureSuffix}.yaml`),
        yaml.dump(mcpResponse),
      );

      const design = inlineExternalizedFrames(mcpResponse);

      // 3. Report reduction
      const reduction = ((rawSize - optimizedSize) / rawSize) * 100;
      const saved = rawSize - optimizedSize;

      console.log("\n=== OPTIMIZATION RESULTS (V3) ===\n");
      console.log(`Raw Figma Response:      ${rawSize.toLocaleString()} bytes`);
      console.log(`Optimized MCP Response:  ${optimizedSize.toLocaleString()} bytes`);
      console.log(
        `Reduction:               ${reduction.toFixed(1)}% (${saved.toLocaleString()} bytes saved)\n`,
      );

      // 4. Verify v3 structure
      console.log("=== V3 STRUCTURE VERIFICATION ===\n");

      expect(mcpResponse.schema).toBe("v3");
      expect(mcpResponse.root).toBeDefined();
      expect(typeof mcpResponse.root).toBe("object");

      expect(mcpResponse).not.toHaveProperty("nodes");
      expect(mcpResponse).not.toHaveProperty("variables");
      expect(mcpResponse).not.toHaveProperty("components");
      expect(mcpResponse).not.toHaveProperty("paints");
      expect(mcpResponse).not.toHaveProperty("stylesPayload");
      console.log("✓ No flat nodes/variables/components/paints dicts");

      const componentSets = mcpResponse.componentSets as Record<string, unknown> | undefined;

      function countNodes(node: any): number {
        return 1 + (node.children ?? []).reduce((s: number, c: any) => s + countNodes(c), 0);
      }
      function findInstances(node: any): any[] {
        const result: any[] = node.type === "INSTANCE" ? [node] : [];
        return result.concat(...(node.children ?? []).map(findInstances));
      }
      function findTextNodes(node: any): any[] {
        const result: any[] = node.type === "TEXT" ? [node] : [];
        return result.concat(...(node.children ?? []).map(findTextNodes));
      }

      const nodeCount = countNodes(design.root);
      const instanceNodes = findInstances(design.root);
      const textNodes = findTextNodes(design.root);
      const componentSetCount = componentSets ? Object.keys(componentSets).length : 0;

      console.log(`✓ Total nodes in tree:       ${nodeCount}`);
      console.log(`✓ INSTANCE nodes:            ${instanceNodes.length}`);
      console.log(`✓ TEXT nodes:                ${textNodes.length}`);
      console.log(`✓ Component sets:            ${componentSetCount}`);

      // Verify componentSets shape — definitions must be absent (converted + deleted)
      expect(mcpResponse).not.toHaveProperty("definitions");
      if (componentSetCount > 0) {
        const firstSet = Object.values(componentSets ?? {})[0];
        expect(firstSet).toHaveProperty("file");
        expect(firstSet).toHaveProperty("propKeys");
        expect(mcpResponse).toHaveProperty("componentSetsFolder");
        console.log(`✓ componentSets shape is correct`);
      }

      // Verify tokens shape
      if (mcpResponse.tokens) {
        const tokenCategories = Object.keys(mcpResponse.tokens);
        const totalTokens = Object.values(mcpResponse.tokens).reduce(
          (n: number, cat: unknown) => n + Object.keys(cat as Record<string, unknown>).length,
          0,
        );
        console.log(`✓ Token categories:          ${tokenCategories.join(", ")}`);
        console.log(`✓ Total tokens:              ${totalTokens}`);
        expect(totalTokens).toBeGreaterThan(0);
      } else {
        console.log(`  (no tokens extracted — design may not repeat values)`);
      }

      for (const textNode of textNodes) {
        expect(textNode.style?.background).toBeUndefined();
      }
      console.log("✓ TEXT nodes have no background");

      const responseStr = JSON.stringify(design);
      const aliasCount = (responseStr.match(/VARIABLE_ALIAS/g) || []).length;
      console.log(`✓ Unresolved VARIABLE_ALIAS: ${aliasCount} (should be 0)`);
      expect(aliasCount).toBe(0);

      expect(responseStr).not.toContain('"display":"flex"');
      expect(responseStr).not.toContain('"flexDirection"');
      console.log("✓ No legacy display/flexDirection at top level");

      if (!includeComponentVariants) expect(optimizedSize).toBeLessThan(rawSize);
      console.log(`\n✓ Size reduction: ${reduction.toFixed(1)}%`);

      console.log("\n=== TEST COMPLETE ===\n");
    });
  },
  900000,
);

function parseCommaSeparatedEnv(value: string | undefined): string[] {
  return value
    ? value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
}

/** Puts the frame files back in root.children, so checks see the whole design tree. */
function inlineExternalizedFrames(response: Record<string, unknown>): Record<string, unknown> {
  const folder = response.framesFolder;
  const root = response.root as { children?: { file: string }[] };
  if (typeof folder !== "string" || !root.children) return response;
  return {
    ...response,
    root: {
      ...root,
      children: root.children.map((stub) => readFrameFile(folder, stub.file)),
    },
  };
}

function readFrameFile(folder: string, file: string): Record<string, unknown> {
  const text = fs.readFileSync(path.join(folder, file), "utf-8");
  return file.endsWith(".json")
    ? (JSON.parse(text) as Record<string, unknown>)
    : (yaml.load(text) as Record<string, unknown>);
}
