import type {ComputeProvider} from "./provider.js";
import {MockComputeProvider} from "./mock.js";
import {ComputeEngineProvider} from "./compute-engine.js";
import {CONFIG} from "../config.js";
import type {MachineProvider} from "./machine-provider.js";
import {MockMachineProvider} from "./machine-mock.js";
import {MachineComputeEngineProvider} from "./machine-compute-engine.js";

const mock = new MockComputeProvider();
const compute = new ComputeEngineProvider();
const mockMachine = new MockMachineProvider();
const computeMachine = new MachineComputeEngineProvider();

export function getComputeProvider(): ComputeProvider {
  return CONFIG.provider === "compute-engine" ? compute : mock;
}

export function getMockProvider(): MockComputeProvider {
  return mock;
}

export function getMachineProvider(): MachineProvider {
  return CONFIG.provider === "compute-engine" ? computeMachine : mockMachine;
}

export function getMockMachineProvider(): MockMachineProvider {
  return mockMachine;
}
