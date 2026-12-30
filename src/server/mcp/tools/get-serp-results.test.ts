import type { SerpBillingReceipt } from "@/server/lib/dataforseo/metered-calls";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getSerpResultsTool } from "./get-serp-results";
import { AppError } from "@/server/lib/errors";
import { DataforseoChargedTaskError } from "@/server/lib/dataforseo/envelope";
import { makeToolContext, textContent } from "./tool-test-support";
import type * as r2CacheModule from "@/server/lib/r2-cache";

const mocks = vi.hoisted(() => ({
  createDataforseoClient: vi.fn(),
  getProjectForOrganization: vi.fn(),
  cache: new Map<string, unknown>(),
}));

vi.mock("cloudflare:workers", () => ({
  env: {},
  waitUntil: (promise: Promise<unknown>) => promise,
}));
vi.mock("@/server/lib/r2-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof r2CacheModule>()),
  getCached: async (key: string) => mocks.cache.get(key) ?? null,
  setCached: async (key: string, value: unknown) => {
    mocks.cache.set(key, value);
  },
}));
vi.mock("@/server/lib/dataforseo", () => ({
  createDataforseoClient: mocks.createDataforseoClient,
  SERP_ANALYSIS_DEPTH: 20,
}));
vi.mock("@/server/features/projects/services/ProjectService", () => ({
  ProjectService: {
    getProjectForOrganization: mocks.getProjectForOrganization,
  },
}));

const toolContext = makeToolContext();

function mockLiveSerp(rows: number) {
  const live = vi.fn<(input: unknown) => Promise<unknown>>().mockResolvedValue(
    Array.from({ length: rows }, (_, index) => ({
      type: "organic",
      rank_absolute: index + 1,
      title: `Result ${index + 1}`,
      url: `https://example.com/${index + 1}`,
      domain: "example.com",
      description: "desc",
    })),
  );
  mocks.createDataforseoClient.mockReturnValue({
    serp: {
      liveBatch: (inputs: unknown[]) =>
        Promise.allSettled(inputs.map((input) => live(input))),
    },
  });
  return live;
}

describe("get_serp_results", () => {
  beforeEach(() => {
    mocks.cache.clear();
    mocks.getProjectForOrganization.mockResolvedValue({
      id: "project_1",
      locationCode: 2840,
      languageCode: "en",
    });
  });

  it("returns provider cost and confirmed settlement separately, including partial failures", async () => {
    mocks.createDataforseoClient.mockReturnValue({
      serp: {
        liveBatch: async (
          _inputs: unknown[],
          receipts: SerpBillingReceipt[],
        ) => {
          receipts.push(
            {
              source: "provider",
              providerCostUsd: 0.006,
              creditsCharged: 3,
              settlementStatus: "confirmed",
              settlementRef: "settled-receipt",
            },
            {
              source: "unknown",
              providerCostUsd: null,
              creditsCharged: null,
              settlementStatus: "pending",
              settlementRef: "pending-receipt",
            },
          );
          return [
            {
              status: "fulfilled",
              value: [{ type: "organic", title: "Result" }],
            },
            {
              status: "rejected",
              reason: new AppError("UPSTREAM_UNAVAILABLE"),
            },
          ];
        },
      },
    });
    const result = await getSerpResultsTool.handler(
      {
        projectId: "project_1",
        queries: [{ keyword: "success" }, { keyword: "failed" }],
      },
      toolContext,
    );
    expect(result.structuredContent?.results[0]).toMatchObject({
      ok: true,
      billing: {
        providerCostUsd: 0.006,
        creditsCharged: 3,
        settlementStatus: "confirmed",
        settlementRef: "settled-receipt",
      },
    });
    expect(result.structuredContent?.results[1]).toMatchObject({
      ok: false,
      billing: {
        providerCostUsd: null,
        creditsCharged: null,
        settlementStatus: "pending",
      },
    });
    expect(result.structuredContent?.meta).toMatchObject({
      billing: { providerCostUsd: null, creditsCharged: null },
    });
    expect(result.structuredContent?.meta).not.toHaveProperty("creditsCharged");
  });

  it("crawls and returns rows to the requested depth", async () => {
    const live = mockLiveSerp(40);

    const result = await getSerpResultsTool.handler(
      {
        projectId: "project_1",
        queries: [{ keyword: "seo tools" }],
        depth: 30,
      },
      toolContext,
    );

    expect(live).toHaveBeenCalledWith(expect.objectContaining({ depth: 30 }));
    // Rows are trimmed to the depth that was crawled, not the fixed top 20.
    expect(textContent(result)).toContain('"seo tools" (30 results)');
  });

  it("answers a repeated query from the saved rows without another paid call", async () => {
    const live = mockLiveSerp(20);
    const args = {
      projectId: "project_1",
      queries: [{ keyword: "seo tools" }],
    };

    const first = await getSerpResultsTool.handler(args, toolContext);
    const repeat = await getSerpResultsTool.handler(args, toolContext);

    expect(live).toHaveBeenCalledTimes(1);
    const firstRow = first.structuredContent?.results[0];
    if (!firstRow?.ok) throw new Error("Expected successful first response");
    expect(repeat.structuredContent?.results[0]).toMatchObject({
      ok: true,
      items: firstRow.items,
    });
    expect(repeat.structuredContent?.meta).toMatchObject({
      creditsCharged: 0,
      billing: {
        providerCostUsd: 0,
        creditsCharged: 0,
        receipts: [expect.objectContaining({ source: "cache" })],
      },
    });
  });

  it("fetches a mobile SERP separately from a saved desktop one", async () => {
    const live = mockLiveSerp(20);
    const query = { projectId: "project_1" };

    await getSerpResultsTool.handler(
      { ...query, queries: [{ keyword: "seo tools" }] },
      toolContext,
    );
    await getSerpResultsTool.handler(
      { ...query, queries: [{ keyword: "seo tools", device: "mobile" }] },
      toolContext,
    );

    expect(live).toHaveBeenCalledTimes(2);
    expect(live).toHaveBeenLastCalledWith(
      expect.objectContaining({ device: "mobile" }),
    );
  });
});

it("keeps successful SERPs cached and reports a failed keyword without retrying or claiming an unknown charge is free", async () => {
  mocks.cache.clear();
  mocks.getProjectForOrganization.mockResolvedValue({
    id: "project_1",
    locationCode: 2840,
    languageCode: "en",
  });
  const batch = vi.fn().mockResolvedValue([
    {
      status: "fulfilled",
      value: [
        {
          type: "organic",
          rank_absolute: 1,
          rank_group: 1,
          title: "Result",
          url: "https://example.com/",
          domain: "example.com",
        },
      ],
    },
    {
      status: "rejected",
      reason: new AppError("UPSTREAM_UNAVAILABLE", "Internal SE Server Error."),
    },
    {
      status: "rejected",
      reason: new DataforseoChargedTaskError(
        "Internal SE Server Error.",
        {
          path: ["serp", "google", "organic", "live", "advanced"],
          costUsd: 0.002,
        },
        false,
        "UPSTREAM_UNAVAILABLE",
      ),
    },
  ]);
  mocks.createDataforseoClient.mockReturnValue({ serp: { liveBatch: batch } });
  const args = {
    projectId: "project_1",
    queries: [
      { keyword: "success" },
      { keyword: "failed" },
      { keyword: "charged failure" },
    ],
    depth: 10,
  };
  const result = await getSerpResultsTool.handler(args, toolContext);
  expect(result.structuredContent?.results).toMatchObject([
    { keyword: "success", ok: true, items: [{ url: "https://example.com/" }] },
    {
      keyword: "failed",
      ok: false,
      errorCode: "UPSTREAM_UNAVAILABLE",
      retryable: true,
      retryAfterSeconds: null,
      providerCostUsd: null,
    },
    {
      keyword: "charged failure",
      ok: false,
      errorCode: "UPSTREAM_UNAVAILABLE",
      retryable: true,
      retryAfterSeconds: null,
      providerCostUsd: 0.002,
    },
  ]);
  expect(batch).toHaveBeenCalledTimes(1);
  const cached = await getSerpResultsTool.handler(
    { projectId: "project_1", queries: [{ keyword: "success" }], depth: 10 },
    toolContext,
  );
  expect(cached.structuredContent?.results).toMatchObject([
    { keyword: "success", ok: true },
  ]);
  expect(batch).toHaveBeenCalledTimes(1);
});
