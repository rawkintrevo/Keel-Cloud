import {useEffect, useState} from "react";
import type {User} from "firebase/auth";
import {onAuthStateChanged, signInWithPopup, signOut} from "firebase/auth";
import {collection, doc, limit, limitToLast, onSnapshot, orderBy, query} from "firebase/firestore";
import {httpsCallable} from "firebase/functions";
import type {AuditEventDocument, HubDocument, MachineDocument, MachineOperationDocument, MachinePresetId, MembershipDocument, OperationDocument, WorkspaceDocument, WorkspacePolicyDocument} from "@keel-cloud/contracts";
import {firebaseAuth, firebaseConfigurationComplete, firebaseDb, firebaseFunctions, googleProvider} from "./lib/firebase";
import "./styles.css";

type HubView = HubDocument & {id: string; latestOperation?: OperationDocument};
type MachineView = MachineDocument & {id: string; latestOperation?: MachineOperationDocument};
type WorkspaceView = WorkspaceDocument & {id: string};
type MemberView = MembershipDocument & {uid: string};
type Tab = "overview" | "members" | "settings";

const demoWorkspace: WorkspaceView = {id: "demo-workspace", name: "Mapache operations", lifecycle: "active", schemaVersion: 1};
const demoHub: HubView = {
  id: "demo-hub", workspaceId: demoWorkspace.id, name: "Primary Keel Hub", presetId: "e2-small", hostname: "hub-demo.example.invalid",
  canonicalUrl: "https://hub-demo.example.invalid", desiredState: "stopped", observedState: "stopped", readiness: "offline", workflowState: "ready", generation: 0, lastCheckedAt: new Date(), observationAgeSeconds: 0,
};
const demoMember: MembershipDocument = {workspaceId: demoWorkspace.id, role: "owner", status: "active", email: "demo@example.com", displayName: "Demo owner"};
const demoPolicy: WorkspacePolicyDocument = {maxHubs: 1, maxConcurrentRunningHubs: 1, allowedPresets: ["e2-small"]};
const demoAuditEvents: Array<AuditEventDocument & {id: string}> = [{id: "demo-audit-1", actorUid: "demo-owner", action: "start", outcome: "accepted", correlationId: "demo-correlation-1"}];
const demoMachines: MachineView[] = [];

export default function App() {
  const demoMode = import.meta.env.VITE_USE_MOCK === "true";
  const configurationError = !demoMode && !firebaseConfigurationComplete;
  const [user, setUser] = useState<User | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceView | null>(demoMode ? demoWorkspace : null);
  const [membership, setMembership] = useState<MembershipDocument | null>(demoMode ? demoMember : null);
  const [members, setMembers] = useState<MemberView[]>(demoMode ? [{uid: "demo-owner", ...demoMember}] : []);
  const [hubs, setHubs] = useState<HubView[]>(demoMode ? [demoHub] : []);
  const [machines, setMachines] = useState<MachineView[]>(demoMode ? demoMachines : []);
  const [tab, setTab] = useState<Tab>("overview");
  const [authReady, setAuthReady] = useState(demoMode);
  const [accessChecked, setAccessChecked] = useState(demoMode);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"viewer" | "operator" | "admin">("viewer");
  const [lastInvite, setLastInvite] = useState<{inviteId: string; email: string; role: string} | null>(null);
  const [notice, setNotice] = useState<string | null>(demoMode ? "Demo mode: lifecycle calls use the local mock provider." : null);
  const [memberships, setMemberships] = useState<MembershipDocument[]>(demoMode ? [demoMember] : []);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(demoMode ? demoWorkspace.id : null);
  const [selectedHubId, setSelectedHubId] = useState<string | null>(demoMode ? demoHub.id : null);
  const [domainInput, setDomainInput] = useState("");
  const [domainBusy, setDomainBusy] = useState(false);
  const [setupBusy, setSetupBusy] = useState(false);
  const [startBusy, setStartBusy] = useState(false);
  const [accessNotice, setAccessNotice] = useState<string | null>(null);
  const [accessRetry, setAccessRetry] = useState(0);
  const [policy, setPolicy] = useState<WorkspacePolicyDocument | null>(demoMode ? demoPolicy : null);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [auditEvents, setAuditEvents] = useState<Array<AuditEventDocument & {id: string}>>(demoMode ? demoAuditEvents : []);
  const [machineDialogOpen, setMachineDialogOpen] = useState(false);
  const [machineName, setMachineName] = useState("");
  const [machinePreset, setMachinePreset] = useState<MachinePresetId>("small");
  const [machineBusy, setMachineBusy] = useState<string | null>(null);
  const [pendingMachine, setPendingMachine] = useState<{name: string; existingIds: string[]; hubId: string} | null>(null);

  useEffect(() => {
    if (pendingMachine && (selectedHubId !== pendingMachine.hubId || machines.some((machine) => machine.name === pendingMachine.name && !pendingMachine.existingIds.includes(machine.id)))) {
      setPendingMachine(null);
      setMachineBusy(null);
    }
  }, [machines, pendingMachine, selectedHubId]);

  useEffect(() => {
    if (!firebaseAuth || demoMode || configurationError) return;
    return onAuthStateChanged(firebaseAuth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
    });
  }, [configurationError, demoMode]);

  useEffect(() => {
    if (demoMode || configurationError) return;
    setAccessChecked(false);
    setMembership(null);
    setWorkspace(null);
    setMembers([]);
    setHubs([]);
    setMachines([]);
    setAuditEvents([]);
    setAccessNotice(null);
    if (!firebaseDb || !user) return;
    const db = firebaseDb;
    const workspaceQuery = query(collection(db, `users/${user.uid}/memberships`), orderBy("workspaceId"));
    let stopWorkspace = () => {};
    let stopCurrentMembership = () => {};
    let stopMembers = () => {};
    let stopHubs = () => {};
    let stopAudit = () => {};
    const stopMemberships = onSnapshot(workspaceQuery, (snapshot) => {
      const activeMemberships = snapshot.docs.map((item) => item.data() as MembershipDocument).filter((item) => item.status === "active");
      setMemberships(activeMemberships);
      const first = activeMemberships.find((item) => item.workspaceId === selectedWorkspaceId) ?? activeMemberships[0];
      stopWorkspace();
      stopCurrentMembership();
      stopMembers();
      stopHubs();
      setMachines([]);
      stopAudit();
      if (!first) {
        setSelectedWorkspaceId(null);
        setMembership(null);
        setWorkspace(null);
        setMembers([]);
        setHubs([]);
        setMachines([]);
        setAuditEvents([]);
        setAccessChecked(true);
        return;
      }
      setSelectedWorkspaceId(first.workspaceId);
      const currentMembershipRef = doc(db, `workspaces/${first.workspaceId}/members/${user.uid}`);
      stopCurrentMembership = onSnapshot(currentMembershipRef, (membershipSnapshot) => {
        if (!membershipSnapshot.exists() || (membershipSnapshot.data() as MembershipDocument).status !== "active") {
          stopWorkspace();
          stopMembers();
          stopHubs();
          setMachines([]);
          stopAudit();
          setMembership(null);
          setWorkspace(null);
          setMembers([]);
          setHubs([]);
          setMachines([]);
          setAuditEvents([]);
          setAccessChecked(true);
          return;
        }
        const authoritativeMembership = membershipSnapshot.data() as MembershipDocument;
        setMembership(authoritativeMembership);
        setAccessChecked(true);
      }, (error) => {
        setAccessNotice(`Your signed-in identity was found, but Firebase could not verify its workspace membership (${firebaseErrorCode(error)}). Try again or sign out and sign in again.`);
        setAccessChecked(true);
      });
      const workspaceRef = doc(db, `workspaces/${first.workspaceId}`);
      stopWorkspace = onSnapshot(workspaceRef, (workspaceSnapshot) => {
        if (workspaceSnapshot.exists()) setWorkspace({id: workspaceSnapshot.id, ...(workspaceSnapshot.data() as WorkspaceDocument)});
      }, (error) => {
        setAccessNotice(`The workspace record could not be loaded from Firebase (${firebaseErrorCode(error)}). Try again or sign out and sign in again.`);
        setAccessChecked(true);
      });
      const membersQuery = collection(db, `workspaces/${first.workspaceId}/members`);
      stopMembers = first.role === "owner" || first.role === "admin" ?
        onSnapshot(membersQuery, (memberSnapshot) => setMembers(memberSnapshot.docs.map((item) => ({uid: item.id, ...(item.data() as MembershipDocument)}))), (error) => setNotice(`Workspace members could not be loaded (${firebaseErrorCode(error)}).`)) :
        onSnapshot(currentMembershipRef, (memberSnapshot) => setMembers(memberSnapshot.exists() ? [{uid: user.uid, ...(memberSnapshot.data() as MembershipDocument)}] : []), (error) => setNotice(`Your workspace membership could not be loaded (${firebaseErrorCode(error)}).`));
      const hubsQuery = query(collection(db, `workspaces/${first.workspaceId}/hubs`), orderBy("name"));
      stopHubs = onSnapshot(hubsQuery, (hubSnapshot) => {
        const nextHubs = hubSnapshot.docs.map((item) => ({id: item.id, ...(item.data() as HubDocument)}));
        setHubs(nextHubs);
        setSelectedHubId((current) => nextHubs.some((hub) => hub.id === current) ? current : nextHubs[0]?.id ?? null);
      }, (error) => setNotice(`Hub records could not be loaded (${firebaseErrorCode(error)}).`));
      if (first.role === "owner" || first.role === "admin") {
        const auditQuery = query(collection(db, `workspaces/${first.workspaceId}/audit`), orderBy("createdAt", "desc"), limit(20));
        stopAudit = onSnapshot(auditQuery, (auditSnapshot) => {
          setAuditEvents(auditSnapshot.docs.map((item) => ({id: item.id, ...(item.data() as AuditEventDocument)})));
        }, (error) => setNotice(`Audit history could not be loaded (${firebaseErrorCode(error)}).`));
      }
    }, (error) => {
      setAccessNotice(`Workspace access could not be loaded from Firebase (${firebaseErrorCode(error)}). Check the browser's connection, then try again.`);
      setAccessChecked(true);
    });
    return () => {
      stopMemberships();
      stopWorkspace();
      stopCurrentMembership();
      stopMembers();
      stopHubs();
      setMachines([]);
      stopAudit();
    };
    }, [accessRetry, configurationError, demoMode, selectedWorkspaceId, user]);

  useEffect(() => {
    if (demoMode || configurationError || !firebaseDb || !workspace || !selectedHubId) return;
    const operationsQuery = query(collection(firebaseDb, `workspaces/${workspace.id}/hubs/${selectedHubId}/operations`), orderBy("createdAt"), limitToLast(1));
    return onSnapshot(operationsQuery, (snapshot) => {
      const latest = snapshot.docs.length > 0 ? snapshot.docs[snapshot.docs.length - 1] : null;
      setHubs((items) => items.map((hub) => hub.id === selectedHubId ? {...hub, latestOperation: latest ? latest.data() as OperationDocument : undefined} : hub));
    }, () => setNotice("Hub operation status could not be loaded."));
  }, [configurationError, demoMode, selectedHubId, workspace]);

  useEffect(() => {
    if (demoMode || configurationError || !workspace || !firebaseFunctions) return;
    httpsCallable(firebaseFunctions, "getWorkspacePolicyCall")({workspaceId: workspace.id}).then((result) => {
      setPolicy(result.data as WorkspacePolicyDocument);
    }).catch(() => setNotice("Workspace policy could not be loaded."));
  }, [configurationError, demoMode, workspace]);

  useEffect(() => {
    if (demoMode || configurationError || !firebaseDb || !workspace || !selectedHubId) return;
    const machinesQuery = query(collection(firebaseDb, `workspaces/${workspace.id}/hubs/${selectedHubId}/machines`), orderBy("name"));
    return onSnapshot(machinesQuery, (snapshot) => {
      setMachines(snapshot.docs.map((item) => ({id: item.id, ...(item.data() as MachineDocument)})));
    }, () => {
      setNotice("Machine records could not be loaded. Refresh to check whether your machine was created.");
      setPendingMachine(null);
      setMachineBusy(null);
    });
  }, [configurationError, demoMode, selectedHubId, workspace]);

  useEffect(() => {
    if (demoMode || configurationError || !firebaseDb || !workspace || !selectedHubId || machines.length === 0) return;
    const db = firebaseDb;
    const stops = machines.map((machine) => onSnapshot(
      query(collection(db, `workspaces/${workspace.id}/hubs/${selectedHubId}/machines/${machine.id}/operations`), orderBy("createdAt"), limitToLast(1)),
      (snapshot) => {
        const latest = snapshot.docs.length > 0 ? snapshot.docs[snapshot.docs.length - 1] : null;
        setMachines((items) => items.map((item) => item.id === machine.id ? {...item, latestOperation: latest ? latest.data() as MachineOperationDocument : undefined} : item));
      },
      () => setNotice("Machine operation status could not be loaded."),
    ));
    return () => stops.forEach((stop) => stop());
  }, [configurationError, demoMode, machines.length, selectedHubId, workspace]);

  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get("invite");
    if (demoMode || configurationError || !token || !user || !firebaseFunctions) return;
    const accept = httpsCallable(firebaseFunctions, "acceptInvitationCall");
    accept({token}).then(() => {
      setNotice("Invitation accepted. Your workspace access is now active.");
      window.history.replaceState({}, "", window.location.pathname);
    }).catch(() => setAccessNotice("This invite could not be accepted for the signed-in Google identity."));
  }, [configurationError, demoMode, user]);

  const currentHub = hubs.find((hub) => hub.id === selectedHubId) ?? hubs[0];
  const activeWorkspace = workspace ?? demoWorkspace;
  const activeMembership = membership ?? demoMember;
  const canOperate = Boolean(membership && membership.role !== "viewer");
  const canManageMembers = Boolean(membership && (membership.role === "owner" || membership.role === "admin"));
  const enteredDomain = domainInput.trim().toLowerCase();
  const domainChanged = Boolean(currentHub?.hostname && enteredDomain && enteredDomain !== currentHub.hostname);

  async function login() {
    if (!firebaseAuth) return;
    try {
      await signInWithPopup(firebaseAuth, googleProvider);
    } catch {
      setNotice("Google sign-in was cancelled or could not be completed.");
    }
  }

  async function runCommand(command: "start" | "stop" | "refresh") {
    if (!currentHub || startBusy) return;
    if (command === "stop" && !window.confirm("Stop the Hub? Connected devices and active collaboration may be interrupted. Devices may continue local work.")) return;
    if (demoMode) {
      if (command === "start") {
        setStartBusy(true);
        await new Promise((resolve) => setTimeout(resolve, 450));
        setStartBusy(false);
      }
      setNotice(command === "start" ? "Starting the mock Hub…" : command === "stop" ? "Stopping the mock Hub…" : "Refreshing mock status…");
      setHubs((items) => items.map((hub) => hub.id === currentHub.id ? {...hub, desiredState: command === "start" ? "running" : command === "stop" ? "stopped" : hub.desiredState, observedState: command === "refresh" ? hub.observedState : command === "start" ? "running" : "stopped", readiness: command === "start" ? "ready" : command === "stop" ? "offline" : hub.readiness, startedAt: command === "start" ? new Date() : hub.startedAt} : hub));
      setTimeout(() => setNotice(command === "start" ? "Hub ready. It stays on until you explicitly stop it." : command === "stop" ? "Hub stopped. Its disk and hostname are retained." : "Status refreshed."), 450);
      return;
    }
    if (!firebaseFunctions) return;
    if (command === "start") setStartBusy(true);
    try {
      const functionName = command === "start" ? "startHub" : command === "stop" ? "stopHub" : "refreshHubStatus";
      const callable = httpsCallable(firebaseFunctions, functionName);
      await callable(command === "refresh" ? {workspaceId: activeWorkspace.id, hubId: currentHub.id} : {workspaceId: activeWorkspace.id, hubId: currentHub.id, requestId: crypto.randomUUID(), ...(command === "stop" ? {acknowledgeDisruption: true} : {})});
      setNotice(`${command[0].toUpperCase()}${command.slice(1)} accepted. Watch the live operation status for readiness.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "The command was rejected.");
    } finally {
      if (command === "start") setStartBusy(false);
    }
  }

  async function inviteMember() {
    if (demoMode) {
      setNotice("Demo mode does not send invitations. Configure Firebase to create a single-use verified-email link.");
      return;
    }
    if (!firebaseFunctions || !inviteEmail) return;
    try {
      const callable = httpsCallable(firebaseFunctions, "createInvitation");
      const result = await callable({workspaceId: activeWorkspace.id, email: inviteEmail, role: inviteRole});
      const data = result.data as {inviteId: string; inviteUrl: string};
      await navigator.clipboard.writeText(data.inviteUrl);
      setLastInvite({inviteId: data.inviteId, email: inviteEmail, role: inviteRole});
      setNotice("Invite link created and copied to the clipboard.");
      setInviteEmail("");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "The invitation could not be created.");
    }
  }

  async function cancelLastInvite() {
    if (!firebaseFunctions || !lastInvite) return;
    try {
      await httpsCallable(firebaseFunctions, "cancelInvitationCall")({workspaceId: activeWorkspace.id, inviteId: lastInvite.inviteId});
      setLastInvite(null);
      setNotice("Invitation cancelled.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "The invitation could not be cancelled.");
    }
  }

  async function revokeMember(uid: string) {
    if (!firebaseFunctions || demoMode) {
      setNotice("Demo mode does not change membership records.");
      return;
    }
    if (!window.confirm("Revoke this member's Firebase workspace access? Their separate Keel account will remain unchanged.")) return;
    try {
      await httpsCallable(firebaseFunctions, "revokeWorkspaceMember")({workspaceId: activeWorkspace.id, uid});
      setNotice("Workspace access revoked.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "The member could not be revoked.");
    }
  }

  async function createHub() {
    if (demoMode) {
      setNotice("Demo mode keeps one adopted mock Hub. Configure Firebase and the Compute provider to provision a VM.");
      return;
    }
    if (!firebaseFunctions) return;
    try {
      await httpsCallable(firebaseFunctions, "createHub")({workspaceId: activeWorkspace.id, name: "Keel Hub", presetId: "e2-small", requestId: crypto.randomUUID()});
      setNotice("Hub provisioning accepted. Owner setup will be required before readiness.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Hub provisioning was rejected.");
    }
  }

  async function createMachine() {
    if (!currentHub || !machineName.trim() || machineBusy) return;
    const name = machineName.trim();
    setMachineBusy("create");
    setMachineDialogOpen(false);
    if (demoMode) {
      const id = `demo-machine-${Date.now()}`;
      setMachines((items) => [...items, {id, workspaceId: activeWorkspace.id, hubId: currentHub.id, name, presetId: machinePreset, machineType: machinePreset === "small" ? "e2-medium" : machinePreset === "medium" ? "e2-standard-2" : "e2-standard-4", desiredState: "stopped", observedState: "stopped", generation: 1, keelRelease: "0.128.0", lastCheckedAt: new Date(), observationAgeSeconds: 0}]);
      setMachineName("");
      setMachineBusy(null);
      setNotice(`${name} was created in the local mock. Start it when you are ready to pair it in Keel.`);
      return;
    }
    if (!firebaseFunctions) { setMachineBusy(null); return; }
    try {
      await httpsCallable(firebaseFunctions, "createMachine")({workspaceId: activeWorkspace.id, hubId: currentHub.id, name, presetId: machinePreset, requestId: crypto.randomUUID()});
      setPendingMachine({name, existingIds: machines.map((machine) => machine.id), hubId: currentHub.id});
      setMachineName("");
      setNotice("Machine provisioning accepted. The portal will show progress here; pairing remains a normal Keel action.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Machine provisioning was rejected.");
      setMachineBusy(null);
    }
  }

  async function runMachineCommand(machine: MachineView, command: "start" | "stop" | "refresh") {
    if (machineBusy) return;
    if (command === "stop" && !window.confirm("Stop this machine? Active work may be interrupted.")) return;
    setMachineBusy(`${machine.id}:${command}`);
    if (demoMode) {
      setMachines((items) => items.map((item) => item.id === machine.id ? {...item, desiredState: command === "start" ? "running" : command === "stop" ? "stopped" : item.desiredState, observedState: command === "refresh" ? item.observedState : command === "start" ? "running" : "stopped", lastCheckedAt: new Date(), observationAgeSeconds: 0} : item));
      setNotice(command === "start" ? "Machine started. Open its Keel UI through the administrator-provided tunnel to pair it." : command === "stop" ? "Machine stopped. Its persistent data and pairing credentials are retained." : "Machine status refreshed.");
      setMachineBusy(null);
      return;
    }
    if (!firebaseFunctions) { setMachineBusy(null); return; }
    try {
      const functionName = command === "start" ? "startMachine" : command === "stop" ? "stopMachine" : "refreshMachineStatus";
      await httpsCallable(firebaseFunctions, functionName)(command === "refresh" ? {workspaceId: activeWorkspace.id, hubId: currentHub?.id, machineId: machine.id} : {workspaceId: activeWorkspace.id, hubId: currentHub?.id, machineId: machine.id, requestId: crypto.randomUUID(), ...(command === "stop" ? {acknowledgeDisruption: true} : {})});
      setNotice(`Machine ${command} accepted. Watch its operation status for completion.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "The machine command was rejected.");
    } finally {
      setMachineBusy(null);
    }
  }

  async function savePolicy(nextPolicy: WorkspacePolicyDocument) {
    if (demoMode) {
      setPolicy(nextPolicy);
      setNotice("Demo policy updated locally.");
      return;
    }
    if (!firebaseFunctions) return;
    setPolicyBusy(true);
    try {
      const result = await httpsCallable(firebaseFunctions, "updateWorkspacePolicyCall")({workspaceId: activeWorkspace.id, ...nextPolicy});
      setPolicy(result.data as WorkspacePolicyDocument);
      setNotice("Workspace policy updated.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Workspace policy could not be updated.");
    } finally {
      setPolicyBusy(false);
    }
  }

  async function setHubDomain() {
    if (!currentHub || !firebaseFunctions || !domainInput.trim()) return;
    setDomainBusy(true);
    try {
      const result = await httpsCallable(firebaseFunctions, "setHubDomain")({workspaceId: activeWorkspace.id, hubId: currentHub.id, hostname: domainInput, requestId: crypto.randomUUID()});
      const data = result.data as {hostname: string; txtRecord: string; txtValue: string};
      setDomainInput(data.hostname);
      const mapacheLabel = data.hostname.endsWith(".mapache.tools") ? data.hostname.slice(0, -".mapache.tools".length) : null;
      setNotice(`Domain saved. Add TXT at ${data.txtRecord} with value ${data.txtValue}.${mapacheLabel ? ` In Squarespace, use TXT host/name _keel-cloud.${mapacheLabel} and A host/name ${mapacheLabel}; do not enter mapache.tools again.` : ""} Keep any unrelated portal CNAME unchanged.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "The Hub domain could not be saved.");
    } finally {
      setDomainBusy(false);
    }
  }

  async function verifyDomain() {
    if (!currentHub || !firebaseFunctions) return;
    setDomainBusy(true);
    try {
      await httpsCallable(firebaseFunctions, "verifyHubDomainCall")({workspaceId: activeWorkspace.id, hubId: currentHub.id});
      setNotice("DNS verified. The Hub will remain unavailable until protected Keel owner setup and HTTPS readiness are complete.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "DNS verification is not complete yet.");
    } finally {
      setDomainBusy(false);
    }
  }

  async function verifyHubSetup() {
    if (!currentHub || !firebaseFunctions) return;
    if (demoMode) {
      setNotice("Demo owner setup is already verified.");
      return;
    }
    setSetupBusy(true);
    try {
      await httpsCallable(firebaseFunctions, "verifyHubSetupCall")({workspaceId: activeWorkspace.id, hubId: currentHub.id});
      setNotice("Protected owner setup verified. The Hub is ready to start and access.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Protected owner setup is not complete yet.");
    } finally {
      setSetupBusy(false);
    }
  }

  if (!authReady) return <div className="center-page"><span className="spinner" />Loading secure access…</div>;
  if (configurationError) return <ConfigurationError />;
  if (!demoMode && !user) return <LoginScreen onLogin={login} />;
  if (!demoMode && !accessChecked) return <div className="center-page"><span className="spinner" />Checking workspace access…</div>;
  if (!demoMode && (!membership || !workspace)) return <AccessPendingScreen user={user} notice={accessNotice} onRetry={() => setAccessRetry((value) => value + 1)} onSignOut={() => firebaseAuth && signOut(firebaseAuth)} />;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark">K</span><span>KEEL <em>CLOUD</em></span></div>
        <div className="workspace-picker"><span className="eyebrow">WORKSPACE</span>{memberships.length > 1 ? <select className="workspace-button" value={activeWorkspace.id} onChange={(event) => setSelectedWorkspaceId(event.target.value)}>{memberships.map((item) => <option key={item.workspaceId} value={item.workspaceId}>{item.workspaceId}</option>)}</select> : <button className="workspace-button" type="button">{activeWorkspace.name}<span>⌄</span></button>}<span className="workspace-role">{activeMembership.role}</span></div>
        <nav className="nav" aria-label="Workspace navigation">
          <button className={tab === "overview" ? "nav-item active" : "nav-item"} onClick={() => setTab("overview")}><span>◈</span>Overview</button>
          <button className={tab === "members" ? "nav-item active" : "nav-item"} onClick={() => setTab("members")}><span>◎</span>Members</button>
          <button className={tab === "settings" ? "nav-item active" : "nav-item"} onClick={() => setTab("settings")}><span>⚙</span>Settings</button>
        </nav>
        <div className="sidebar-bottom"><div className="security-note"><span className="status-dot" />Secure control plane<div>Keel login remains separate</div></div>{user && <button className="signout" onClick={() => firebaseAuth && signOut(firebaseAuth)}>Sign out</button>}</div>
      </aside>
      <main className="main-content">
        <header className="topbar"><div><span className="breadcrumb">WORKSPACE /</span><h1>{tab === "overview" ? "Hub control" : tab === "members" ? "Workspace members" : "Workspace settings"}</h1></div><div className="topbar-actions"><span className="environment-pill"><span className="pulse" />{demoMode ? "LOCAL MOCK" : "LIVE"}</span>{user && <div className="avatar">{(user.displayName ?? user.email ?? "U").slice(0, 1).toUpperCase()}</div>}</div></header>
        {notice && <div className="notice" role="status"><span>✦</span>{notice}<button aria-label="Dismiss" onClick={() => setNotice(null)}>×</button></div>}
        {tab === "overview" && <Overview startBusy={startBusy} hub={currentHub} hubs={hubs} machines={machines} selectedHubId={currentHub?.id ?? ""} onSelectHub={setSelectedHubId} canOperate={canOperate} canManageDomain={canManageMembers} canManageMachines={canManageMembers} domainInput={domainInput} domainChanged={domainChanged} setDomainInput={setDomainInput} domainBusy={domainBusy} setupBusy={setupBusy} onSetDomain={setHubDomain} onVerifyDomain={verifyDomain} onVerifySetup={verifyHubSetup} canCreate={canManageMembers} onCommand={runCommand} onCreate={createHub} onCreateMachine={() => { setMachineName(""); setMachineDialogOpen(true); }} onMachineCommand={runMachineCommand} machineDialogOpen={machineDialogOpen} machineName={machineName} machinePreset={machinePreset} setMachineName={setMachineName} setMachinePreset={setMachinePreset} machineBusy={machineBusy} onSubmitMachine={createMachine} onCloseMachine={() => setMachineDialogOpen(false)} />}
        {tab === "members" && <Members members={members} canManage={canManageMembers} email={inviteEmail} role={inviteRole} lastInvite={lastInvite} setEmail={setInviteEmail} setRole={setInviteRole} onInvite={inviteMember} onCancelInvite={cancelLastInvite} onRevoke={revokeMember} />}
        {tab === "settings" && <Settings workspace={activeWorkspace} demoMode={demoMode} policy={policy ?? demoPolicy} auditEvents={auditEvents} canReadAudit={canManageMembers} editable={activeMembership.role === "owner"} busy={policyBusy} onSave={savePolicy} />}
      </main>
    </div>
  );
}

function AccessPendingScreen({user, notice, onRetry, onSignOut}: {user: User | null; notice: string | null; onRetry: () => void; onSignOut: () => void}) {
  return <div className="login-page"><div className="login-card"><div className="brand centered"><span className="brand-mark">K</span><span>KEEL <em>CLOUD</em></span></div><div className="login-kicker">ACCESS PENDING</div><h1>{notice ? "Workspace access could not be checked." : "Invitation required."}</h1><p>{notice ?? (user?.email ? `${user.email} is signed in, but does not have an active workspace membership.` : "This Google identity does not have an active workspace membership.")} {!notice && "Ask a workspace owner to send a single-use invite link."}</p>{notice && <button className="primary-button full" onClick={onRetry}>Try again</button>}<button className="secondary-button full" onClick={onSignOut}>Sign out</button><div className="login-foot"><span className="status-dot" />No tenant data or compute controls are available</div></div></div>;
}

function firebaseErrorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as {code: unknown}).code);
    return code.replace(/^firebase\//, "");
  }
  return "unknown-error";
}

function LoginScreen({onLogin}: {onLogin: () => void}) {
  return <div className="login-page"><div className="login-card"><div className="brand centered"><span className="brand-mark">K</span><span>KEEL <em>CLOUD</em></span></div><div className="login-kicker">PRIVATE CONTROL PLANE</div><h1>Bring your Hub<br /><span>online when you need it.</span></h1><p>Start and stop your Keel Hub without changing the native device experience. Access is invite-only.</p><button className="google-button" onClick={onLogin}><span className="google-g">G</span>Continue with Google</button><div className="login-foot"><span className="status-dot" />Firebase Auth · workspace-scoped access</div></div></div>;
}

function ConfigurationError() {
  return <div className="login-page"><div className="login-card"><div className="brand centered"><span className="brand-mark">K</span><span>KEEL <em>CLOUD</em></span></div><div className="login-kicker">CONFIGURATION REQUIRED</div><h1>Firebase settings are missing.</h1><p>Set VITE_USE_MOCK=true for the local demo, or provide the Firebase web configuration and rebuild the portal for live use.</p><div className="login-foot"><span className="status-dot" />The portal did not fall back to demo-owner access</div></div></div>;
}

function Overview({startBusy, hub, hubs, machines, selectedHubId, onSelectHub, canOperate, canManageDomain, canManageMachines, domainInput, domainChanged, setDomainInput, domainBusy, setupBusy, onSetDomain, onVerifyDomain, onVerifySetup, canCreate, onCommand, onCreate, onCreateMachine, onMachineCommand, machineDialogOpen, machineName, machinePreset, setMachineName, setMachinePreset, machineBusy, onSubmitMachine, onCloseMachine}: {startBusy: boolean; hub?: HubView; hubs: HubView[]; machines: MachineView[]; selectedHubId: string; onSelectHub: (hubId: string) => void; canOperate: boolean; canManageDomain: boolean; canManageMachines: boolean; domainInput: string; domainChanged: boolean; setDomainInput: (value: string) => void; domainBusy: boolean; setupBusy: boolean; onSetDomain: () => void; onVerifyDomain: () => void; onVerifySetup: () => void; canCreate: boolean; onCommand: (command: "start" | "stop" | "refresh") => void; onCreate: () => void; onCreateMachine: () => void; onMachineCommand: (machine: MachineView, command: "start" | "stop" | "refresh") => void; machineDialogOpen: boolean; machineName: string; machinePreset: MachinePresetId; setMachineName: (value: string) => void; setMachinePreset: (value: MachinePresetId) => void; machineBusy: string | null; onSubmitMachine: () => void; onCloseMachine: () => void}) {
  if (!hub) return <section className="empty-state"><div className="empty-icon">◈</div><h2>No Hubs yet</h2><p>An owner or admin can provision the first isolated Keel Hub from the workspace.</p>{canCreate && <button className="primary-button" onClick={onCreate}>Provision first Hub <span>→</span></button>}</section>;
  const recent = isRecentObservation(hub.lastCheckedAt, hub.observationAgeSeconds);
  const operationPending = Boolean(hub.activeOperationId) || ["accepted", "dispatching", "submitted", "checking"].includes(hub.latestOperation?.state ?? "");
  const ready = hub.workflowState === "ready" && hub.readiness === "ready" && hub.observedState === "running" && recent && !operationPending;
  const running = hub.observedState === "running";
  const pending = operationPending || startBusy;
  const setupRequired = hub.workflowState === "awaiting_owner_setup";
  const canStart = canOperate && !pending && hub.observedState === "stopped" && (hub.workflowState === "ready" || (setupRequired && canManageDomain));
  const domainPending = !hub.hostname || hub.domainStatus !== "verified" || hub.workflowState === "dns_setup_pending";
  const canStop = canOperate && (
    running ||
    (!pending && ["provisioning", "dns_setup_pending", "awaiting_owner_setup"].includes(hub.workflowState)) ||
    (pending && hub.observedState !== "stopping" && hub.observedState !== "stopped" && (hub.desiredState === "running" || ["provisioning", "dns_setup_pending"].includes(hub.workflowState)))
  );
  return <>
    <section className="hero-row"><div><div className="eyebrow accent">MANAGED HUB</div><h2>{hub.name}</h2><p className="muted">One dedicated VM · {hub.presetId} · {hub.hostname ?? "Domain not assigned"}</p>{hubs.length > 1 && <label className="hub-selector">HUB<select value={selectedHubId} onChange={(event) => onSelectHub(event.target.value)}>{hubs.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}</div><span className={`state-badge ${ready ? "ready" : running ? "warning" : "offline"}`}><span className="state-dot" />{ready ? "Ready" : domainPending ? "DNS setup pending" : setupRequired ? "Owner setup required" : hub.workflowState === "needs_attention" ? "Needs attention" : running ? "Running · checking" : hub.observedState === "stopping" ? "Stopping" : hub.observedState === "provisioning" || hub.observedState === "staging" || hub.observedState === "unknown" ? "Provisioning" : hub.observedState === "missing" ? "Missing" : hub.observedState === "error" ? "Error" : "Stopped"}</span></section>
    <section className="hub-card"><div className="hub-card-header"><div className="hub-identity"><div className="hub-glyph">◒</div><div><h3>{hub.name}</h3><a href={ready ? hub.canonicalUrl : undefined} onClick={(event) => !ready && event.preventDefault()} target="_blank" rel="noopener noreferrer" className={ready ? "hub-link" : "hub-link disabled"}>{hub.hostname ?? "Assign a domain to continue"}<span>↗</span></a></div></div><div className="hub-card-tools">{ready && hub.canonicalUrl && <CopyAddressButton value={hub.canonicalUrl} />}<button className="icon-button" title="Refresh status" onClick={() => onCommand("refresh")}>↻</button></div></div><div className="metrics"><Metric label="Observed VM" value={titleCase(hub.observedState)} tone={running ? "green" : "neutral"} /><Metric label="Hub readiness" value={titleCase(hub.readiness)} tone={ready ? "green" : "neutral"} /><Metric label="Last checked" value={formatTime(hub.lastCheckedAt)} tone="neutral" /><Metric label="Operation" value={pending ? "In progress" : "None"} tone={pending ? "amber" : "neutral"} /></div>{domainPending && <div className="setup-panel"><strong>Connect this Hub to a domain.</strong><DomainSetupInstructions instructions={hub.dnsInstructions ?? "Use a hostname you control, such as keel.mapache.tools. The portal can be deployed and used while DNS is pending."} />{canManageDomain && <div className="inline-form"><label className="sr-only" htmlFor="hub-domain">Hub hostname</label><input id="hub-domain" value={domainInput || hub.hostname || ""} onChange={(event) => setDomainInput(event.target.value)} placeholder="keel.mapache.tools" disabled={domainBusy} /><button className="primary-button" onClick={domainChanged ? onSetDomain : hub.hostname ? onVerifyDomain : onSetDomain} disabled={domainBusy || (!hub.hostname && !domainInput.trim())}>{domainChanged ? "Save domain" : hub.hostname ? "Verify DNS" : "Save domain"} <span>→</span></button></div>}</div>}{setupRequired && <div className="setup-panel"><strong>Protected owner setup is required.</strong><OwnerSetupInstructions instructions={hub.ownerSetupInstructions ?? "Create the first Keel owner through the protected upstream setup flow, close registration, then have an administrator verify the Hub before portal start is enabled."} /><button className="secondary-button" disabled={!canManageDomain || setupBusy || pending || !running} onClick={onVerifySetup}>{setupBusy ? "Verifying…" : "Verify owner setup"}</button></div>}<div className="hub-actions"><button className="primary-button" disabled={!canStart} aria-busy={startBusy} onClick={() => onCommand("start")}>{startBusy ? <><span className="spinner" aria-hidden="true" /> Starting…</> : <>{setupRequired ? "Start setup Hub" : "Start Hub"} <span>→</span></>}</button><button className="secondary-button" disabled={!canStop} onClick={() => onCommand("stop")}>{pending && !running ? "Stop / cancel" : "Stop Hub"}</button><button className="ghost-button" disabled={!ready || !hub.canonicalUrl} onClick={() => ready && hub.canonicalUrl && window.open(hub.canonicalUrl, "_blank", "noopener,noreferrer")}>Open Keel <span>↗</span></button></div></section>
    <div className="two-column"><section className="panel"><div className="panel-heading"><div><span className="eyebrow">LIFECYCLE</span><h3>On until stopped</h3></div><span className="mini-label">EXPLICIT CONTROL</span></div><p>This Hub stays running after you sign out or close this portal. Compute charges continue until an authorized member explicitly stops it.</p><div className="timeline"><TimelineItem label="Request" active={hub.desiredState === "running"} /><TimelineItem label="VM observed" active={running} /><TimelineItem label="Keel ready" active={ready} /></div></section><section className="panel"><div className="panel-heading"><div><span className="eyebrow">ACCESS</span><h3>Separate authentication</h3></div><span className="lock">⌑</span></div><p>Open Keel in a new tab and sign in with your Keel account. A workspace invite does not create or grant a Keel account.</p><div className="access-row"><span className="status-dot" />{ready ? "Canonical HTTPS verified" : "Waiting for verified readiness"}<span className="access-arrow">→</span></div></section></div>
    <MachinesPanel machines={machines} canManage={canManageMachines} canOperate={canOperate} onCreate={onCreateMachine} onCommand={onMachineCommand} dialogOpen={machineDialogOpen} machineName={machineName} machinePreset={machinePreset} setMachineName={setMachineName} setMachinePreset={setMachinePreset} busy={machineBusy} onSubmit={onSubmitMachine} onClose={onCloseMachine} />
    {hub.lastSafeError && <div className="error-panel"><span className="error-icon">!</span><div><strong>{hub.lastSafeError.message}</strong><p>Correlation ID: {hub.lastSafeError.correlationId}</p></div></div>}
  </>;
}

function MachinesPanel({machines, canManage, canOperate, onCreate, onCommand, dialogOpen, machineName, machinePreset, setMachineName, setMachinePreset, busy, onSubmit, onClose}: {machines: MachineView[]; canManage: boolean; canOperate: boolean; onCreate: () => void; onCommand: (machine: MachineView, command: "start" | "stop" | "refresh") => void; dialogOpen: boolean; machineName: string; machinePreset: MachinePresetId; setMachineName: (value: string) => void; setMachinePreset: (value: MachinePresetId) => void; busy: string | null; onSubmit: () => void; onClose: () => void}) {
  return <section className="panel machines-panel"><div className="panel-heading"><div><span className="eyebrow accent">MACHINES</span><h3>Keel workers</h3></div>{canManage && <button className="primary-button" onClick={onCreate} disabled={Boolean(busy)} aria-busy={busy === "create"}>{busy === "create" ? <><span className="machine-create-spinner" aria-hidden="true" /> Adding machine…</> : <>Add machine <span>→</span></>}</button>}</div><p className="muted">These GCP VMs run Keel and pair through its normal device flow. The portal controls infrastructure only; it does not configure accounts, skills, models, or pairing credentials.</p>{machines.length === 0 ? <div className="machine-empty"><strong>No machines yet</strong><span>Choose a fixed size to provision a persistent worker for this Hub.</span></div> : <div className="machine-list">{machines.map((machine) => { const pending = Boolean(machine.activeOperationId) || ["accepted", "dispatching", "submitted", "checking"].includes(machine.latestOperation?.state ?? ""); const running = machine.observedState === "running"; return <article className="machine-row" key={machine.id}><div className="machine-main"><div className="machine-icon">▦</div><div><strong>{machine.name}</strong><small>{titleCase(machine.presetId)} · {machine.machineType} · Keel {machine.keelRelease}</small></div></div><span className={`machine-state ${running ? "running" : pending ? "pending" : ""}`}>{pending ? "In progress" : titleCase(machine.observedState)}</span><div className="machine-actions"><button className="icon-button" title={`Refresh ${machine.name}`} disabled={Boolean(busy)} onClick={() => onCommand(machine, "refresh")}>↻</button>{running ? <button className="secondary-button" disabled={!canOperate || pending || Boolean(busy)} onClick={() => onCommand(machine, "stop")}>Stop</button> : <button className="secondary-button" disabled={!canOperate || pending || Boolean(busy)} onClick={() => onCommand(machine, "start")}>Start</button>}</div>{machine.lastSafeError && <p className="machine-error">{machine.lastSafeError.message}</p>}<p className="machine-access">{machine.accessInstructions ?? "Use the administrator-provided IAP tunnel to reach Keel at localhost:8787, then complete normal pairing against this Hub."}</p></article>; })}</div>}{dialogOpen && <div className="machine-dialog" role="dialog" aria-modal="true" aria-labelledby="machine-dialog-title"><div className="machine-dialog-card"><span className="eyebrow accent">NEW MACHINE</span><h3 id="machine-dialog-title">Provision a Keel worker</h3><label>Machine name<input autoFocus value={machineName} onChange={(event) => setMachineName(event.target.value)} placeholder="Worker one" /></label><fieldset><legend>Size</legend>{(["small", "medium", "large"] as const).map((preset) => <label className="preset-option" key={preset}><input type="radio" name="machine-preset" value={preset} checked={machinePreset === preset} onChange={() => setMachinePreset(preset)} /><span><strong>{titleCase(preset)}</strong><small>{preset === "small" ? "e2-medium · shared CPU · 4 GiB" : preset === "medium" ? "e2-standard-2 · 2 vCPUs · 8 GiB" : "e2-standard-4 · 4 vCPUs · 16 GiB"}</small></span></label>)}</fieldset><p className="fine-print">Running machines incur Compute charges. Stopped machines retain their persistent disk, which continues to cost money. Pairing and Keel configuration happen separately in Keel.</p><div className="hub-actions"><button className="secondary-button" onClick={onClose}>Cancel</button><button className="primary-button" disabled={!machineName.trim() || busy === "create"} onClick={onSubmit}>{busy === "create" ? "Provisioning…" : "Provision machine"} <span>→</span></button></div></div></div>}</section>;
}

function CopyableCode({value}: {value: string}) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }

  return <div className="code-block"><code>{value}</code><button type="button" onClick={copy}>{copied ? "Copied" : "Copy"}</button></div>;
}

function CopyAddressButton({value}: {value: string}) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }
  return <button className="ghost-button copy-address" type="button" onClick={copy} aria-label={copied ? "Hub address copied" : "Copy Hub address"}>{copied ? "Copied" : "Copy address"}</button>;
}

function DomainSetupInstructions({instructions}: {instructions: string}) {
  const txtMatch = instructions.match(/Add TXT at the full DNS name ([^\s]+) with value ([^\s.]+)\./);
  const editorMatch = instructions.match(/enter TXT host\/name "([^"]+)" and A host\/name "([^"]+)"/);
  const addressMatch = instructions.match(/Add an A record at ([^\s]+) pointing to ([^\s.]+)\./);
  if (!txtMatch || !addressMatch) return <p>{instructions}</p>;
  const [, fullTxtName, txtValue] = txtMatch;
  const [, fullAddress, addressValue] = addressMatch;
  const txtHost = editorMatch?.[1] ?? fullTxtName;
  const addressHost = editorMatch?.[2] ?? fullAddress;
  return <div className="setup-instructions"><p>Add these records in your DNS provider. If you are using Squarespace for <code className="inline-code">mapache.tools</code>, enter the shorter host/name values shown below.</p><div className="dns-records"><DnsRecord type="TXT" label="Verification" host={txtHost} value={txtValue} fullName={fullTxtName} /><DnsRecord type="A" label="Hub address" host={addressHost} value={addressValue} fullName={fullAddress} /></div><p className="setup-note">Leave the portal's existing <code className="inline-code">keel</code> CNAME unchanged. Return here and choose <strong>Verify DNS</strong>.</p></div>;
}

function DnsRecord({type, label, host, value, fullName}: {type: string; label: string; host: string; value: string; fullName: string}) {
  return <div className="dns-record"><div className="dns-record-title"><span>{type}</span><strong>{label}</strong></div><div className="dns-field"><small>Host / name</small><CopyableCode value={host} /></div><div className="dns-field"><small>{type === "TXT" ? "Value" : "Points to"}</small><CopyableCode value={value} /></div><small className="dns-full-name">Full name: <code>{fullName}</code></small></div>;
}

function OwnerSetupInstructions({instructions}: {instructions: string}) {
  return <div className="setup-instructions">{instructions.split(/\r?\n/).filter(Boolean).map((line, index) => {
    const commandStart = line.indexOf("gcloud compute ssh ");
    if (commandStart < 0) return <p className="instruction-step" key={`${index}-${line}`}>{line}</p>;
    return <div className="instruction-step" key={`${index}-${line}`}><p>{line.slice(0, commandStart).trim()}</p><CopyableCode value={line.slice(commandStart).trim()} /></div>;
  })}</div>;
}

function Members({members, canManage, email, role, lastInvite, setEmail, setRole, onInvite, onCancelInvite, onRevoke}: {members: MemberView[]; canManage: boolean; email: string; role: "viewer" | "operator" | "admin"; lastInvite: {inviteId: string; email: string; role: string} | null; setEmail: (value: string) => void; setRole: (value: "viewer" | "operator" | "admin") => void; onInvite: () => void; onCancelInvite: () => void; onRevoke: (uid: string) => void}) {
  return <section className="page-section"><div className="section-intro"><div><span className="eyebrow accent">WORKSPACE ACCESS</span><h2>Members</h2><p>Firebase workspace membership controls who can operate this Hub. Keel accounts and device credentials remain separate.</p></div></div><div className="member-grid"><div className="panel member-list"><div className="panel-heading"><div><span className="eyebrow">ACTIVE MEMBERS</span><h3>Workspace access</h3></div><span className="count-pill">{members.filter((member) => member.status === "active").length}</span></div>{members.filter((member) => member.status === "active").map((member) => <div className="member-row" key={member.uid}><div className="avatar large">{(member.displayName ?? member.email ?? member.uid).slice(0, 1).toUpperCase()}</div><div><strong>{member.displayName ?? member.email ?? member.uid}</strong><small>{member.email ?? "Verified Google identity"}</small></div><span className="role-chip owner">{member.role}</span>{canManage && member.role !== "owner" && <button className="member-revoke" onClick={() => onRevoke(member.uid)}>Revoke</button>}</div>)}<div className="member-row muted-row"><div className="avatar large ghost">+</div><div><strong>Invite-only</strong><small>New members appear after acceptance</small></div></div></div><div className="panel invite-panel"><div className="panel-heading"><div><span className="eyebrow">ADD A MEMBER</span><h3>Copy an invite link</h3></div><span className="lock">⌑</span></div>{canManage ? <><label>Email address<input type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="person@company.com" /></label><label>Role<select value={role} onChange={(event) => setRole(event.target.value as typeof role)}><option value="viewer">Viewer · read-only</option><option value="operator">Operator · start/stop</option><option value="admin">Admin · manage access</option></select></label><button className="primary-button full" onClick={onInvite} disabled={!email}>Create invite link <span>→</span></button>{lastInvite && <div className="invite-status"><p className="fine-print">Pending invite copied for {lastInvite.email} ({lastInvite.role}).</p><button className="ghost-button" onClick={onCancelInvite}>Cancel invite</button></div>}<p className="fine-print">Links expire after 7 days, bind to a verified email, and can only be used once.</p></> : <p className="muted">Only workspace owners and admins can create or revoke invitations.</p>}</div></div></section>;
}

function Settings({workspace, demoMode, policy, auditEvents, canReadAudit, editable, busy, onSave}: {workspace: WorkspaceView; demoMode: boolean; policy: WorkspacePolicyDocument; auditEvents: Array<AuditEventDocument & {id: string}>; canReadAudit: boolean; editable: boolean; busy: boolean; onSave: (policy: WorkspacePolicyDocument) => void}) {
  const [maxHubs, setMaxHubs] = useState(policy.maxHubs);
  const [maxRunning, setMaxRunning] = useState(policy.maxConcurrentRunningHubs);
  useEffect(() => { setMaxHubs(policy.maxHubs); setMaxRunning(policy.maxConcurrentRunningHubs); }, [policy.maxConcurrentRunningHubs, policy.maxHubs]);
  return <section className="page-section"><div className="section-intro"><div><span className="eyebrow accent">POLICY & OPERATIONS</span><h2>Settings</h2><p>Server-controlled limits keep infrastructure changes scoped to approved presets and workspace ownership.</p></div></div><div className="settings-grid"><div className="panel setting-card"><span className="eyebrow">WORKSPACE</span><h3>{workspace.name}</h3><dl><dt>Lifecycle</dt><dd>{workspace.lifecycle}</dd><dt>Schema</dt><dd>v{workspace.schemaVersion}</dd><dt>Provider</dt><dd>{demoMode ? "Mock provider" : "Compute Engine"}</dd></dl></div><div className="panel setting-card"><span className="eyebrow">RESOURCE POLICY</span><h3>Conservative defaults</h3><dl><dt>Hubs per workspace</dt><dd>{policy.maxHubs}</dd><dt>Running Hubs</dt><dd>{policy.maxConcurrentRunningHubs} reserved maximum</dd><dt>Machine preset</dt><dd>{policy.allowedPresets.join(", ")}</dd></dl>{editable && <div className="policy-form"><label>Maximum Hubs<input type="number" min="1" max="100" value={maxHubs} onChange={(event) => setMaxHubs(Number(event.target.value))} /></label><label>Maximum running<input type="number" min="1" max="100" value={maxRunning} onChange={(event) => setMaxRunning(Number(event.target.value))} /></label><button className="secondary-button" disabled={busy || maxHubs < 1 || maxRunning < 1 || maxRunning > maxHubs} onClick={() => onSave({maxHubs, maxConcurrentRunningHubs: maxRunning, allowedPresets: ["e2-small"]})}>{busy ? "Saving…" : "Save policy"}</button></div>}</div><div className="panel setting-card wide"><div className="panel-heading"><div><span className="eyebrow">AUDIT TRAIL</span><h3>Recent activity</h3></div><span className="lock">⌑</span></div>{canReadAudit ? auditEvents.length > 0 ? <ol className="audit-list">{auditEvents.map((event) => <li key={event.id}><div><strong>{titleCase(event.action)}</strong><small>{event.actorUid} · {event.outcome}</small></div><code>{event.correlationId}</code></li>)}</ol> : <p className="muted">No recorded workspace activity yet.</p> : <p className="muted">Audit history is limited to workspace owners and administrators.</p>}</div><div className="panel setting-card wide"><span className="eyebrow">SECURITY NOTE</span><h3>Revocation has two systems</h3><p>Revoking Firebase membership stops portal control immediately. It does not revoke a user's separate Keel account or paired device credentials; use Keel's own account/device controls as part of offboarding.</p></div></div></section>;
}

function Metric({label, value, tone}: {label: string; value: string; tone: string}) { return <div className="metric"><span>{label}</span><strong className={`metric-value ${tone}`}>{value}</strong></div>; }
function TimelineItem({label, active}: {label: string; active: boolean}) { return <div className={active ? "timeline-item active" : "timeline-item"}><span className="timeline-dot" /><span>{label}</span></div>; }
function titleCase(value: string) { return value.replaceAll("_", " ").replace(/\b\w/g, (character) => character.toUpperCase()); }
function formatTime(value: unknown) { if (!value) return "Not checked"; if (value instanceof Date) return value.toLocaleTimeString([], {hour: "numeric", minute: "2-digit"}); if (typeof value === "object" && value && "toDate" in value && typeof value.toDate === "function") return value.toDate().toLocaleTimeString([], {hour: "numeric", minute: "2-digit"}); return "Recently"; }
function isRecentObservation(value: unknown, ageSeconds?: number): boolean {
  if (typeof ageSeconds === "number") return ageSeconds <= 120;
  if (value instanceof Date) return Date.now() - value.getTime() <= 120_000;
  if (typeof value === "object" && value && "toMillis" in value && typeof value.toMillis === "function") return Date.now() - value.toMillis() <= 120_000;
  return false;
}
