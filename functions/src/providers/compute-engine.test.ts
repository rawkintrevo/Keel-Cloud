import {describe, expect, it} from "vitest";
import type {ApprovedHubSpec} from "@keel-cloud/contracts";
import {startupScript} from "./compute-engine.js";

const spec: ApprovedHubSpec = {
  workspaceId: "workspace-1",
  hubId: "hub-1",
  name: "Test Hub",
  presetId: "e2-small",
  projectId: "demo-project",
  zone: "us-central1-a",
  region: "us-central1",
  hostname: "hub-1.example.invalid",
  canonicalUrl: "https://hub-1.example.invalid",
  image: "projects/ubuntu-os-cloud/global/images/family/ubuntu-2204-lts",
  network: "keel-cloud",
  subnetwork: "keel-cloud-us-central1",
};

describe("Compute startup script", () => {
  it("uses the JSON installed flag before skipping Hub installation", () => {
    const script = startupScript(spec, "keel-disk-hub-1");

    expect(script).toContain(
      "HUB_STATUS_JSON=\"$(runuser -u keel -- env HOME=\"$DATA_DIR\" keel hub status --json 2>/dev/null || true)\"",
    );
    expect(script).toContain(
      "if ! printf '%s' \"$HUB_STATUS_JSON\" | grep -Eq '\"installed\"[[:space:]]*:[[:space:]]*true'; then",
    );
    expect(script).toContain("keel hub install --https=off --allow-registration=true");
    expect(script).not.toContain("if ! runuser -u keel -- env HOME=\"$DATA_DIR\" keel hub status --json >/dev/null 2>&1; then");
  });
});
