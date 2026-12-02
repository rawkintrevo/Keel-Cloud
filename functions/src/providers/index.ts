import type {ComputeProvider} from "./provider.js";
import {MockComputeProvider} from "./mock.js";
import {ComputeEngineProvider} from "./compute-engine.js";
import {CONFIG} from "../config.js";

const mock = new MockComputeProvider();
const compute = new ComputeEngineProvider();

export function getComputeProvider(): ComputeProvider {
  return CONFIG.provider === "compute-engine" ? compute : mock;
}

export function getMockProvider(): MockComputeProvider {
  return mock;
}
