import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

function honoPathToOpenApi(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

describe("OpenAPI 3.0.3 conformance & Swagger UI (#259)", () => {
  it("serves valid OpenAPI 3.0.3 JSON and documents every registered route", async () => {
    const app = createApp();
    const res = await app.request("/api/openapi.json");
    expect(res.status).toBe(200);

    const spec = (await res.json()) as {
      openapi: string;
      info: { title: string; version: string };
      paths: Record<string, Record<string, Record<string, unknown>>>;
      components: { schemas: Record<string, unknown> };
    };

    expect(spec.openapi).toBe("3.0.3");
    expect(spec.info?.title).toBeTruthy();
    expect(spec.info?.version).toBeTruthy();
    expect(spec.paths).toBeTypeOf("object");
    expect(spec.components?.schemas).toBeTypeOf("object");

    // Verify every registered app route (excluding middleware & OpenAPI/docs self-routes) is documented
    const ignoredPaths = new Set(["/api/openapi.json", "/docs"]);
    for (const route of app.routes) {
      const method = route.method.toLowerCase();
      if (method === "all" || ignoredPaths.has(route.path)) continue;
      const openApiPath = honoPathToOpenApi(route.path);
      expect(
        spec.paths[openApiPath],
        `Missing OpenAPI path for ${route.method} ${route.path} (${openApiPath})`,
      ).toBeDefined();
      expect(
        spec.paths[openApiPath]?.[method],
        `Missing OpenAPI method ${method.toUpperCase()} for ${openApiPath}`,
      ).toBeDefined();
    }

    // Verify fixed discrepancies
    const filesPost = spec.paths["/v1/files"]?.post as {
      requestBody: { content: Record<string, { schema: { required?: string[]; properties?: Record<string, unknown> } }> };
    };
    expect(filesPost.requestBody.content["application/json"]).toBeDefined();
    expect(filesPost.requestBody.content["multipart/form-data"]).toBeUndefined();
    expect(filesPost.requestBody.content["application/json"]?.schema.required).toEqual([
      "contentBase64",
      "mime",
    ]);

    const transferOfferPost = spec.paths["/v1/transfer/offer"]?.post as {
      responses: Record<string, unknown>;
    };
    expect(transferOfferPost.responses["200"]).toBeDefined();
    expect(transferOfferPost.responses["201"]).toBeUndefined();

    const claimResolvePost = spec.paths["/v1/claims/{id}/resolve"]?.post as {
      requestBody: { content: { "application/json": { schema: { required: string[] } } } };
    };
    expect(claimResolvePost.requestBody.content["application/json"].schema.required).toContain(
      "reportHash",
    );

    const ttlSweepPost = spec.paths["/v1/maintenance/ttl-sweep"]?.post as {
      responses: {
        "200": { content: { "application/json": { schema: { properties: Record<string, unknown> } } } };
      };
    };
    const ttlProps = Object.keys(
      ttlSweepPost.responses["200"].content["application/json"].schema.properties,
    );
    expect(ttlProps).toEqual([
      "batchesChecked",
      "unitsChecked",
      "batchesBumped",
      "unitsBumped",
      "lastSweepAt",
    ]);

    // Verify previously missing routes are present
    expect(spec.paths["/api/auth/sep10/challenge"]?.get).toBeDefined();
    expect(spec.paths["/v1/owners/{owner}/units"]?.get).toBeDefined();
    expect(spec.paths["/v1/service-centers/{address}/claims"]?.get).toBeDefined();
    expect(spec.paths["/v1/brands/batches/jobs/{jobId}"]?.get).toBeDefined();
  });

  it("renders Swagger UI with JSON-serialized OpenAPI URL", async () => {
    const app = createApp();
    const res = await app.request("https://api.veritag.test/docs");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('url: "https://api.veritag.test/api/openapi.json"');
  });
});
