import {getApps, initializeApp} from "firebase-admin/app";
import {getAuth} from "firebase-admin/auth";
import {getFirestore} from "firebase-admin/firestore";
import {getFunctions} from "firebase-admin/functions";

const app = getApps().length > 0 ? getApps()[0] : initializeApp();

export const auth = getAuth(app);
export const db = getFirestore(app);
export const lifecycleTaskQueue = getFunctions(app).taskQueue("processLifecycleTask");
export {FieldPath, FieldValue, Timestamp} from "firebase-admin/firestore";
