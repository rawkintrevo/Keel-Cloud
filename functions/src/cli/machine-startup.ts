import {CONFIG} from "../config.js";
import {machineStartupScript} from "../providers/machine-startup.js";

// Render only: the caller chooses where to execute this root-only guest script.
process.stdout.write(machineStartupScript({keelRelease: CONFIG.machineRelease}));
