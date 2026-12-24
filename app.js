const STORAGE_KEY = "tempo-insieme-demo-v1";
const GRACE_MS = 5 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

const $ = (selector) => document.querySelector(selector);
const state = loadState();
let cameraStream = null;
let faceLandmarker = null;
let visionModule = null;
let detectionTimer = 0;
let lastFaceDetected = null;
let toastTimeout;
let lastTickState = "";
let supabaseClient = null;
let connectedUser = null;
let connectedFamilyId = null;
let connectedSummary = null;
let realtimeChannel = null;
let connectedInviteCode = "";
let authMode = "login";
let connectedRefreshPending = false;
let accountSetupPromise = null;

function initialState() {
  return {
    role: "child",
    limitMinutes: 120,
    session: null,
    history: [],
    messages: [
      { from: "parent", text: "Quando vuoi giocare, chiedimelo qui. Decidiamo insieme! 💜", at: Date.now() }
    ],
    requestPending: false,
    notificationsEnabled: false
  };
}

function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    return saved && typeof saved === "object" ? { ...initialState(), ...saved } : initialState();
  } catch {
    return initialState();
  }
}

function saveState() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => toast.classList.remove("show"), 2700);
}

function appIsConnected() {
  return !!supabaseClient && !!connectedUser && !!connectedFamilyId;
}

function setAuthFeedback(message, isError = false) {
  const feedback = $("#auth-feedback");
  feedback.textContent = message;
  feedback.classList.toggle("error", isError);
}

function setAuthMode(mode) {
  authMode = mode;
  const registering = mode === "signup" || mode === "profile";
  const completingProfile = mode === "profile";
  $("#auth-title").textContent = completingProfile ? "Completa il profilo" : registering ? "Crea il tuo account" : "Entra nel tuo account";
  $("#auth-description").textContent = completingProfile
    ? "Questo account non è ancora collegato a una famiglia. Scegli il profilo e inserisci i dati per collegarlo."
    : registering
      ? "Crea il profilo genitore oppure unisciti alla famiglia con il codice invito."
      : "Accedi per collegarti al profilo del tuo genitore o di tuo figlio.";
  $("#signup-fields").hidden = !registering;
  $("#auth-submit").textContent = completingProfile ? "Collega account" : registering ? "Crea account" : "Accedi";
  $("#auth-toggle").hidden = completingProfile;
  $("#auth-toggle-label").textContent = registering ? "Hai già un account?" : "Non hai un account?";
  $("#auth-toggle").textContent = registering ? "Accedi" : "Registrati";
  $("#auth-email").required = !completingProfile;
  $("#auth-password").required = !completingProfile;
  $("#auth-email").hidden = completingProfile;
  $("#auth-password").hidden = completingProfile;
  $("#auth-name").required = registering;
  $("#auth-password").autocomplete = registering ? "new-password" : "current-password";
  $("#invite-field").hidden = !registering || $("#auth-role").value !== "child";
  $("#invite-result").hidden = true;
  setAuthFeedback("");
}

async function signOutConnectedAccount() {
  const { error } = await supabaseClient.auth.signOut();
  if (error) throw error;
  if (realtimeChannel) {
    await supabaseClient.removeChannel(realtimeChannel);
    realtimeChannel = null;
  }
  connectedUser = null;
  connectedFamilyId = null;
  connectedSummary = null;
  state.session = null;
  state.history = [];
  state.messages = [];
  showAuthentication("login");
}

function showAuthentication(mode = "login") {
  $("#auth-screen").hidden = false;
  $("#auth-config-note").hidden = !!supabaseClient;
  $("#app-shell").hidden = true;
  setAuthMode(mode);
  if (mode === "profile" && connectedUser) {
    const metadata = connectedUser.user_metadata || {};
    $("#auth-name").value ||= metadata.display_name || "";
    if (metadata.family_role === "parent" || metadata.family_role === "child") $("#auth-role").value = metadata.family_role;
    $("#auth-invite").value ||= metadata.invite_code || "";
    $("#invite-field").hidden = $("#auth-role").value !== "child";
  }
}

function hideAuthentication() {
  $("#auth-screen").hidden = true;
  $("#app-shell").hidden = false;
}

async function initializeSupabase() {
  const config = window.APP_CONFIG;
  if (!config?.supabaseUrl || !config?.supabaseAnonKey) return;
  showAuthentication();
  try {
    if (!window.supabase?.createClient) {
      await new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2";
        script.onload = resolve;
        script.onerror = () => reject(new Error("Non riesco a caricare il client Supabase. Controlla la connessione e ricarica la pagina."));
        document.head.append(script);
      });
    }
    if (!window.supabase?.createClient) throw new Error("Il client Supabase non è disponibile.");
    supabaseClient = window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
    });
    $("#auth-config-note").hidden = true;
    supabaseClient.auth.onAuthStateChange((_event, session) => {
      connectedUser = session?.user || null;
      if (connectedUser) {
        window.setTimeout(() => loadConnectedFamily().catch(handleConnectedError), 0);
      } else {
        if (realtimeChannel) {
          supabaseClient.removeChannel(realtimeChannel);
          realtimeChannel = null;
        }
        connectedFamilyId = null;
        connectedSummary = null;
        showAuthentication("login");
      }
    });
    supabaseClient.auth.getSession().then(({ data, error }) => {
      if (error) throw error;
      connectedUser = data.session?.user || null;
      if (connectedUser) return loadConnectedFamily();
      showAuthentication("login");
    }).catch(handleConnectedError);
  } catch (error) {
    supabaseClient = null;
    console.error("Supabase initialization failed", error);
    setAuthFeedback(error.message || "Configurazione Supabase non valida.", true);
  }
}

async function completeAccountSetup(user) {
  if (accountSetupPromise) return accountSetupPromise;
  accountSetupPromise = (async () => {
    const metadata = user.user_metadata || {};
    const displayName = String(metadata.display_name || "").trim();
    if (!displayName) return;
    if (metadata.family_role === "parent") {
      const { data, error } = await supabaseClient.rpc("create_family", { p_display_name: displayName });
      if (error) throw error;
      connectedInviteCode = data.invite_code;
    } else if (metadata.family_role === "child" && metadata.invite_code) {
      const { error } = await supabaseClient.rpc("join_family", {
        p_invite_code: metadata.invite_code,
        p_display_name: displayName
      });
      if (error) throw error;
    } else {
      return;
    }
  })();
  try {
    return await accountSetupPromise;
  } finally {
    accountSetupPromise = null;
  }
}

async function loadConnectedFamily() {
  if (!connectedUser) return;
  let { data: summary, error } = await supabaseClient.rpc("get_family_summary");
  if (error?.message.includes("non collegato")) {
    await completeAccountSetup(connectedUser);
    ({ data: summary, error } = await supabaseClient.rpc("get_family_summary"));
  }
  if (error) {
    if (error.message.includes("non collegato")) {
      showAuthentication("profile");
      setAuthFeedback("Completa il profilo per collegare questo account alla famiglia.");
      return;
    }
    throw error;
  }

  connectedSummary = summary;
  connectedFamilyId = summary.family_id;
  state.role = summary.role;
  state.limitMinutes = summary.time_limit_minutes;
  state.displayName = summary.members.find((member) => member.role === summary.role)?.display_name || (summary.role === "parent" ? "Genitore" : "Figlio");
  if (summary.invite_code) connectedInviteCode = summary.invite_code;
  await refreshConnectedData();
  connectRealtime();
  hideAuthentication();
  render();
}

async function refreshConnectedData() {
  if (!appIsConnected()) return;
  const [sessionsResult, messagesResult] = await Promise.all([
    supabaseClient.from("game_sessions").select("*").eq("family_id", connectedFamilyId).order("requested_at", { ascending: false }).limit(40),
    supabaseClient.from("family_messages").select("*").eq("family_id", connectedFamilyId).order("created_at", { ascending: false }).limit(80)
  ]);
  if (sessionsResult.error) throw sessionsResult.error;
  if (messagesResult.error) throw messagesResult.error;

  const sessionRows = sessionsResult.data || [];
  const active = sessionRows.find((item) => ["requested", "running", "paused", "grace", "overdue"].includes(item.status));
  state.session = active ? {
    id: active.id,
    status: active.status,
    startedAt: active.started_at ? Date.parse(active.started_at) : null,
    elapsedMs: active.elapsed_seconds * 1000,
    limitMinutes: active.limit_minutes,
    graceStartedAt: active.grace_started_at ? Date.parse(active.grace_started_at) : null,
    requestedAt: Date.parse(active.requested_at),
    parentNotified: active.status === "overdue"
  } : null;
  state.requestPending = active?.status === "requested";
  state.history = sessionRows.filter((item) => ["ended", "overdue"].includes(item.status) && item.started_at).map((item) => ({
    startedAt: Date.parse(item.started_at),
    endedAt: item.ended_at ? Date.parse(item.ended_at) : Date.now(),
    durationMs: item.elapsed_seconds * 1000,
    dateKey: new Date(item.started_at).toDateString()
  }));
  const otherRole = state.role === "parent" ? "child" : "parent";
  state.messages = (messagesResult.data || []).reverse().map((item) => ({
    id: item.id,
    from: item.sender_id === null ? "system" : item.sender_id === connectedUser.id ? state.role : otherRole,
    text: item.body,
    at: Date.parse(item.created_at)
  }));
  if (state.role === "parent") {
    const alerts = state.messages.filter((message) =>
      message.id && message.from === "system" && message.text.startsWith("Avviso per il genitore:")
    );
    const latest = alerts.at(-1);
    if (latest) {
      const cursorKey = `tempo-insieme-last-alert-${connectedUser.id}`;
      const cursor = localStorage.getItem(cursorKey);
      if (cursor && BigInt(latest.id) > BigInt(cursor)) showParentNotification(latest.text);
      if (!cursor || BigInt(latest.id) > BigInt(cursor)) localStorage.setItem(cursorKey, String(latest.id));
    }
  }
}

async function showParentNotification(message) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    if (registration?.showNotification) {
      await registration.showNotification("Tempo insieme", { body: message, tag: "session-overdue", icon: new URL("./icon.svg", document.baseURI).href });
    } else {
      new Notification("Tempo insieme", { body: message, tag: "session-overdue" });
    }
  } catch (error) {
    console.error("Could not show the parent notification", error);
  }
}

function connectRealtime() {
  if (!appIsConnected()) return;
  if (realtimeChannel) supabaseClient.removeChannel(realtimeChannel);
  realtimeChannel = supabaseClient.channel(`family:${connectedFamilyId}`)
    .on("postgres_changes", { event: "*", schema: "public", table: "game_sessions", filter: `family_id=eq.${connectedFamilyId}` }, scheduleConnectedRefresh)
    .on("postgres_changes", { event: "UPDATE", schema: "public", table: "families", filter: `id=eq.${connectedFamilyId}` }, scheduleConnectedRefresh)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "family_messages", filter: `family_id=eq.${connectedFamilyId}` }, scheduleConnectedRefresh)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "family_members", filter: `family_id=eq.${connectedFamilyId}` }, scheduleConnectedRefresh)
    .subscribe((status) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") showToast("Connessione in tempo reale interrotta. Riprovo a collegarmi.");
    });
}

function scheduleConnectedRefresh() {
  if (connectedRefreshPending) return;
  connectedRefreshPending = true;
  window.setTimeout(() => {
    connectedRefreshPending = false;
    Promise.all([
      supabaseClient.rpc("get_family_summary"),
      refreshConnectedData()
    ]).then(([summaryResult]) => {
      if (summaryResult.error) throw summaryResult.error;
      connectedSummary = summaryResult.data;
      state.limitMinutes = connectedSummary.time_limit_minutes;
      state.displayName = connectedSummary.members.find((member) => member.role === state.role)?.display_name || state.displayName;
      if (connectedSummary.invite_code) connectedInviteCode = connectedSummary.invite_code;
      render();
    }).catch(handleConnectedError);
  }, 180);
}

function requestRemoteClockCheck(sessionId) {
  const session = state.session;
  if (!session || session.id !== sessionId || session.deadlineCheckPending) return;
  session.deadlineCheckPending = true;
  supabaseClient.rpc("refresh_game_session", { p_session_id: sessionId })
    .then(({ error }) => { if (error) throw error; return refreshConnectedData(); })
    .then(render)
    .catch(handleConnectedError)
    .finally(() => { if (state.session?.id === sessionId) state.session.deadlineCheckPending = false; });
}

function handleConnectedError(error) {
  console.error("Family app operation failed", error);
  const message = error?.message || "Errore di connessione al servizio.";
  if (connectedUser && !connectedFamilyId) {
    showAuthentication("profile");
    setAuthFeedback(message, true);
  } else if (!$("#auth-screen").hidden) setAuthFeedback(message, true);
  else showToast(message);
}

async function submitAuthentication(event) {
  event.preventDefault();
  if (!supabaseClient) {
    setAuthFeedback("Per collegare due telefoni configura prima Supabase seguendo SUPABASE_SETUP.md.", true);
    return;
  }
  const email = $("#auth-email").value.trim();
  const password = $("#auth-password").value;
  $("#auth-submit").disabled = true;
  setAuthFeedback("Un momento…");
  try {
    if (authMode === "login") {
      const { error } = await supabaseClient.auth.signInWithPassword({ email, password });
      if (error) throw error;
      setAuthFeedback("Accesso effettuato. Carico la tua famiglia…");
      return;
    }

    const displayName = $("#auth-name").value.trim();
    const role = $("#auth-role").value;
    const inviteCode = $("#auth-invite").value.trim();
    if (!displayName) throw new Error("Scrivi il nome del profilo.");
    if (role === "child" && !inviteCode) throw new Error("Inserisci il codice invito dato dal genitore.");
    if (authMode === "profile") {
      if (role === "parent") {
        const { data, error } = await supabaseClient.rpc("create_family", { p_display_name: displayName });
        if (error) throw error;
        connectedInviteCode = data.invite_code;
      } else {
        const { error } = await supabaseClient.rpc("join_family", { p_invite_code: inviteCode, p_display_name: displayName });
        if (error) throw error;
      }
      await loadConnectedFamily();
      return;
    }
    const { data, error } = await supabaseClient.auth.signUp({
      email,
      password,
      options: { data: { display_name: displayName, family_role: role, invite_code: role === "child" ? inviteCode : null } }
    });
    if (error) throw error;
    if (!data.session) {
      setAuthFeedback("Controlla la tua email, conferma l’account e poi accedi: la famiglia verrà collegata dopo la conferma.");
      return;
    }
    connectedUser = data.user;
    await completeAccountSetup(data.user);
    await loadConnectedFamily();
  } catch (error) {
    handleConnectedError(error);
  } finally {
    $("#auth-submit").disabled = false;
  }
}

async function saveConnectedLimit() {
  const limit = Number($("#time-limit").value);
  if (!Number.isInteger(limit) || limit < 5 || limit > 360) {
    showToast("Scegli un limite tra 5 e 360 minuti.");
    return;
  }
  const { error } = await supabaseClient.rpc("set_family_time_limit", { p_minutes: limit });
  if (error) throw error;
  const { data, error: summaryError } = await supabaseClient.rpc("get_family_summary");
  if (summaryError) throw summaryError;
  connectedSummary = data;
  state.limitMinutes = data.time_limit_minutes;
  showToast(`Limite aggiornato a ${limit} minuti.`);
  render();
}

async function copyInviteCode(code) {
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
    showToast("Codice invito copiato.");
  } catch {
    showToast(`Codice invito: ${code}`);
  }
}

function formatClock(milliseconds) {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function elapsedMs(session, now = Date.now()) {
  const storedElapsed = session.elapsedMs || 0;
  if (session.status === "running") return storedElapsed + now - session.startedAt;
  if (session.status === "grace" || session.status === "overdue") return storedElapsed + now - session.graceStartedAt;
  return storedElapsed;
}

function getSessionProgress(now = Date.now()) {
  const session = state.session;
  if (!session || !["running", "paused", "grace", "overdue"].includes(session.status)) return null;
  const limitMs = (session.limitMinutes || state.limitMinutes) * 60_000;
  const elapsed = elapsedMs(session, now);
  if (appIsConnected() && (
    (session.status === "running" && elapsed >= limitMs) ||
    (session.status === "grace" && now - session.graceStartedAt >= GRACE_MS)
  )) {
    requestRemoteClockCheck(session.id);
    return {
      elapsed,
      limitMs,
      remaining: Math.max(0, limitMs - elapsed),
      graceRemaining: Math.max(0, GRACE_MS - (now - (session.graceStartedAt || now)))
    };
  }
  if (session.status === "running" && elapsed >= limitMs) {
    const storedElapsed = session.elapsedMs || 0;
    session.status = "grace";
    session.elapsedMs = limitMs;
    session.graceStartedAt = session.startedAt + (limitMs - storedElapsed);
    saveState();
    showToast("Tempo concordato terminato: hai 5 minuti per concludere.");
  }
  if (session.status === "grace" && now - session.graceStartedAt >= GRACE_MS) {
    session.status = "overdue";
    saveState();
    notifyParent();
  }
  return { elapsed, limitMs, remaining: Math.max(0, limitMs - elapsed), graceRemaining: Math.max(0, GRACE_MS - (now - (session.graceStartedAt || now))) };
}

function notifyParent() {
  if (appIsConnected()) return;
  if (state.session?.parentNotified) return;
  state.session.parentNotified = true;
  state.messages.push({ from: "system", text: "Avviso: la sessione di Luca ha superato il tempo concordato e i 5 minuti per concludere.", at: Date.now() });
  saveState();
  showToast("Il genitore è stato avvisato dopo i 5 minuti.");
  if (state.notificationsEnabled && "Notification" in window && Notification.permission === "granted") {
    new Notification("Tempo insieme", { body: "La sessione ha superato il tempo concordato.", tag: "session-overdue" });
  }
}

function finalizeSession() {
  const session = state.session;
  if (!session || !["running", "paused", "grace", "overdue"].includes(session.status)) return;
  if (appIsConnected()) {
    supabaseClient.rpc("end_game_session", { p_session_id: session.id })
      .then(({ error }) => { if (error) throw error; return refreshConnectedData(); })
      .then(render).catch(handleConnectedError);
    return;
  }
  session.elapsedMs = elapsedMs(session);
  session.status = "ended";
  session.endedAt = Date.now();
  state.history.unshift({
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    durationMs: session.elapsedMs || 0,
    dateKey: new Date(session.startedAt).toDateString()
  });
  state.session = null;
  saveState();
  showToast("Sessione terminata. Bravo per aver rispettato il vostro accordo!");
}

function render() {
  const isParent = state.role === "parent";
  const session = state.session;
  const progress = getSessionProgress();
  const isGrace = session && ["grace", "overdue"].includes(session.status);
  const roleName = appIsConnected() ? state.displayName : isParent ? "Papà" : "Luca";

  $("#active-name").textContent = roleName;
  $("#active-role").textContent = isParent ? "Profilo genitore" : "Profilo figlio";
  $("#greeting").textContent = `Ciao, ${roleName} 👋`;
  $("#active-avatar").textContent = isParent ? "P" : "L";
  $("#top-avatar").textContent = isParent ? "P" : "L";
  $("#active-avatar").className = `avatar ${isParent ? "avatar-parent" : "avatar-child"}`;
  $("#top-avatar").className = `avatar top-avatar ${isParent ? "avatar-parent" : "avatar-child"}`;
  $("#family-subtitle").textContent = appIsConnected()
    ? `${connectedSummary.members.length} profili · collegati`
    : "2 profili · solo demo";
  const childIsConnected = appIsConnected() && connectedSummary.members.some((member) => member.role === "child");
  const canInviteChild = appIsConnected() && isParent && !childIsConnected && !!connectedInviteCode;
  $("#family-connection").setAttribute("aria-label", appIsConnected() ? "Account collegato alla famiglia" : "Demo locale");
  $("#family-connection").classList.toggle("offline", !appIsConnected());
  $("#family-invite-panel").hidden = !canInviteChild;
  $("#family-share-banner").hidden = !canInviteChild;
  $("#family-invite-code").textContent = connectedInviteCode;
  $("#family-invite-mobile").textContent = connectedInviteCode;
  $("#switch-role").textContent = appIsConnected() ? "↪" : "⇄";
  $("#switch-role").setAttribute("aria-label", appIsConnected() ? "Esci dall’account" : "Cambia profilo");
  $("#switch-role").title = appIsConnected() ? "Esci dall’account" : "Cambia profilo";
  $("#account-action").hidden = !appIsConnected();
  $("#footer-disclaimer").textContent = appIsConnected()
    ? "Account, chat e sessioni sono collegati tramite il progetto Supabase della tua famiglia."
    : "Demo: profili, chat e dati restano solo su questo dispositivo.";
  $("#chat-encryption").textContent = appIsConnected() ? "◈ Chat di famiglia" : "◈ Solo demo locale";
  $("#role-banner").hidden = isParent;
  $("#child-actions").hidden = isParent;
  $("#parent-actions").hidden = !isParent;
  $("#role-banner-switch").hidden = appIsConnected();
  $("#role-banner-switch").textContent = "Vai al profilo genitore →";
  if (document.activeElement !== $("#time-limit")) $("#time-limit").value = state.limitMinutes;
  $("#approval-box").hidden = !(isParent && state.requestPending);
  $("#end-parent-session").hidden = !(appIsConnected() && isParent && session?.status === "overdue");
  $("#save-limit").disabled = !!(session && ["running", "paused", "grace", "overdue"].includes(session.status));

  if (session?.status === "requested") {
    setStatus("Richiesta inviata", "requested");
    $("#session-heading").textContent = isParent ? "Richiesta in attesa" : "In attesa di risposta";
    $("#timer-value").textContent = "··:··";
    $("#timer-caption").textContent = "in attesa";
    $("#allowance-value").textContent = `${session.limitMinutes || state.limitMinutes} min`;
    $("#timer-message").textContent = isParent ? "Luca ti ha chiesto il permesso di giocare." : "Il genitore riceverà la tua richiesta quando aprirà l’app.";
  } else if (session && progress && ["running", "paused", "grace", "overdue"].includes(session.status)) {
    setStatus(session.status === "running" ? "In corso" : session.status === "paused" ? "In pausa" : session.status === "grace" ? "5 minuti extra" : "Tempo superato", session.status);
    $("#session-heading").textContent = session.status === "paused" ? "Sessione in pausa" : isGrace ? "È ora di concludere" : "Buon divertimento!";
    $("#timer-value").textContent = isGrace ? formatClock(progress.graceRemaining) : formatClock(progress.remaining);
    $("#timer-caption").textContent = isGrace ? "per concludere" : session.status === "paused" ? "in pausa" : "tempo rimasto";
    $("#allowance-value").textContent = `${session.limitMinutes || state.limitMinutes} min`;
    $("#timer-message").textContent = isGrace ? "Il genitore riceverà un avviso solo quando i 5 minuti saranno finiti." : session.status === "paused" ? "Il timer riparte quando riprendi la sessione." : "Il timer conta il tempo della sessione, non rileva se stai guardando lo schermo.";
  } else {
    setStatus("In attesa", "idle");
    $("#session-heading").textContent = isParent ? "Nessuna sessione attiva" : "Pronto quando vuoi";
    $("#timer-value").textContent = "--:--";
    $("#timer-caption").textContent = "tempo disponibile";
    $("#allowance-value").textContent = `${state.limitMinutes} min`;
    $("#timer-message").textContent = isParent ? "Imposta un limite e approva le richieste di gioco." : "Il timer parte quando il genitore approva la richiesta.";
  }

  const activeSession = session && ["running", "paused", "grace", "overdue"].includes(session.status);
  $("#request-session").hidden = isParent || !!session;
  $("#pause-session").hidden = isParent || !activeSession || !["running", "paused"].includes(session.status);
  $("#pause-session").textContent = session?.status === "paused" ? "Riprendi sessione" : "Metti in pausa";
  $("#end-session").hidden = isParent || !activeSession;
  $("#grace-note").hidden = !session || !["grace", "overdue"].includes(session.status);
  $("#presence-title").textContent = activeSession ? session.status === "paused" ? "Sessione in pausa" : "Sessione attiva" : "Non in sessione";
  $("#presence-detail").textContent = cameraStream ? "Anteprima locale · nessun video inviato" : activeSession ? "Stato gestito manualmente" : "La fotocamera non è attiva";
  $("#ai-presence").textContent = faceLandmarker
    ? lastFaceDetected === null ? "IA sul dispositivo: avvio…" : lastFaceDetected ? "IA sul dispositivo: volto visibile" : "IA sul dispositivo: volto non rilevato"
    : cameraStream ? "IA sul dispositivo: caricamento del modello…" : "IA sul dispositivo: non attiva";
  $("#presence-indicator").classList.toggle("live", !!activeSession && session.status !== "paused");
  const ringFraction = progress && ["running", "paused"].includes(session?.status) ? Math.min(1, progress.remaining / progress.limitMs) : isGrace ? .08 : 0;
  $("#timer-ring").style.background = `conic-gradient(${isGrace ? "#ffad68" : "#8e7cff"} ${Math.max(3, ringFraction * 360)}deg,#2a2e44 ${Math.max(3, ringFraction * 360)}deg)`;
  renderStats();
  renderCalendar();
  renderMessages();
  const pendingCount = state.requestPending && !isParent ? "1" : "";
  $("#chat-count").hidden = !pendingCount;
}

function setStatus(label, className) {
  const status = $("#session-status");
  status.className = `status-pill status-${className}`;
  status.innerHTML = `<span class="status-dot"></span><span>${label}</span>`;
}

function requestSession() {
  if (state.session) return;
  if (appIsConnected()) {
    supabaseClient.rpc("request_game_session")
      .then(({ error }) => { if (error) throw error; return refreshConnectedData(); })
      .then(() => { render(); showToast("Richiesta inviata al genitore."); })
      .catch(handleConnectedError);
    return;
  }
  state.session = { status: "requested", requestedAt: Date.now(), limitMinutes: state.limitMinutes };
  state.requestPending = true;
  state.messages.push({ from: "child", text: "Posso giocare? Ho chiesto una nuova sessione. 🎮", at: Date.now() });
  saveState();
  render();
  showToast("Richiesta inviata. Papà la vedrà quando aprirà l’app.");
}

function approveRequest() {
  if (!state.requestPending) return;
  if (appIsConnected()) {
    supabaseClient.rpc("decide_game_session", { p_session_id: state.session.id, p_approved: true })
      .then(({ error }) => { if (error) throw error; return refreshConnectedData(); })
      .then(() => { render(); showToast("Richiesta approvata: il timer è partito."); })
      .catch(handleConnectedError);
    return;
  }
  state.requestPending = false;
  state.session = { status: "running", startedAt: Date.now(), elapsedMs: 0, limitMinutes: state.limitMinutes, parentNotified: false };
  state.messages.push({ from: "parent", text: `Va bene! Hai ${state.limitMinutes} minuti. Buon divertimento 💜`, at: Date.now() });
  saveState();
  render();
  showToast("Richiesta approvata: il timer è partito.");
}

function switchRole() {
  if (appIsConnected()) {
    signOutConnectedAccount().catch(handleConnectedError);
    return;
  }
  state.role = state.role === "child" ? "parent" : "child";
  saveState();
  render();
  showToast(state.role === "parent" ? "Profilo genitore (demo locale)." : "Profilo figlio (demo locale).");
}

function togglePause() {
  const session = state.session;
  if (!session) return;
  if (appIsConnected()) {
    const paused = session.status === "running";
    supabaseClient.rpc("set_game_session_paused", { p_session_id: session.id, p_paused: paused })
      .then(({ error }) => { if (error) throw error; return refreshConnectedData(); })
      .then(render).catch(handleConnectedError);
    return;
  }
  if (session.status === "running") {
    session.elapsedMs = elapsedMs(session);
    session.status = "paused";
    session.pausedAt = Date.now();
  } else if (session.status === "paused") {
    session.status = "running";
    session.startedAt = Date.now();
  }
  saveState();
  render();
}

function renderStats() {
  const now = Date.now();
  const todayKey = new Date().toDateString();
  const entries = [...state.history];
  if (state.session && ["running", "paused", "grace", "overdue"].includes(state.session.status)) {
    entries.push({ dateKey: new Date(state.session.startedAt).toDateString(), durationMs: elapsedMs(state.session, now) });
  }
  const todayMs = entries.filter((entry) => entry.dateKey === todayKey).reduce((total, entry) => total + entry.durationMs, 0);
  const weekMs = entries.filter((entry) => now - new Date(entry.dateKey).getTime() < 7 * DAY).length;
  $("#today-played").innerHTML = `${Math.floor(todayMs / 60_000)}<span> min</span>`;
  $("#sessions-count").textContent = weekMs;
  $("#stats-message").textContent = todayMs > state.limitMinutes * 60_000 ? "Ricordati di fare una pausa." : "Ogni pausa è una buona scelta.";
  $("#weekly-chart").innerHTML = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - (6 - index));
    const total = entries.filter((entry) => entry.dateKey === date.toDateString()).reduce((sum, entry) => sum + entry.durationMs, 0);
    const height = Math.min(37, Math.max(4, total / (state.limitMinutes * 60_000) * 33));
    return `<span class="chart-bar ${index === 6 ? "today" : ""}" style="height:${height}px" title="${Math.floor(total / 60_000)} minuti"></span>`;
  }).join("");
}

function renderCalendar() {
  const now = new Date();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - 6);
  $("#week-label").textContent = `${start.toLocaleDateString("it-IT", { day: "numeric", month: "short" })} – ${now.toLocaleDateString("it-IT", { day: "numeric", month: "short" })}`;
  const entries = [...state.history];
  if (state.session && ["running", "paused", "grace", "overdue"].includes(state.session.status)) {
    entries.push({ startedAt: state.session.startedAt, dateKey: new Date(state.session.startedAt).toDateString(), durationMs: elapsedMs(state.session) });
  }
  $("#week-grid").innerHTML = Array.from({ length: 7 }, (_, index) => {
    const day = new Date(start);
    day.setDate(day.getDate() + index);
    const hasPlay = entries.some((entry) => entry.dateKey === day.toDateString());
    const isToday = day.toDateString() === now.toDateString();
    return `<div class="day-cell ${isToday ? "today" : ""}"><span class="day-name">${day.toLocaleDateString("it-IT", { weekday: "short" })}</span><span class="day-number">${day.getDate()}</span><span class="day-bar ${hasPlay ? "has-play" : ""}"></span></div>`;
  }).join("");
  const recent = [...state.history].sort((a, b) => b.startedAt - a.startedAt).slice(0, 4);
  if (state.session && ["running", "paused", "grace", "overdue"].includes(state.session.status)) {
    recent.unshift({ startedAt: state.session.startedAt, durationMs: elapsedMs(state.session), active: true });
  }
  $("#history-list").innerHTML = recent.length ? recent.map((entry) => {
    const date = new Date(entry.startedAt);
    return `<div class="history-entry"><span class="history-icon">${entry.active ? "◉" : "◷"}</span><span class="history-copy"><strong>${entry.active ? "Sessione in corso" : "Sessione di gioco"}</strong><small>${date.toLocaleDateString("it-IT", { weekday: "long", day: "numeric", month: "short" })} · ${date.toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" })}</small></span><span class="history-duration">${Math.floor(entry.durationMs / 60_000)} min</span></div>`;
  }).join("") : `<div class="empty-history">Le sessioni approvate appariranno qui.</div>`;
}

function renderMessages() {
  const messages = state.messages.slice(-40);
  const container = $("#chat-messages");
  container.replaceChildren();
  messages.forEach((message) => {
    const mine = message.from === state.role;
    const label = message.from === "system"
      ? "Promemoria"
      : appIsConnected()
        ? connectedSummary.members.find((member) => member.role === message.from)?.display_name || (message.from === "parent" ? "Genitore" : "Figlio")
        : message.from === "parent" ? "Papà" : "Luca";
    const bubble = document.createElement("div");
    bubble.className = `message ${mine ? "mine" : ""}`;
    const meta = document.createElement("div");
    meta.className = "message-meta";
    meta.textContent = `${label} · ${new Date(message.at).toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" })}`;
    const body = document.createElement("div");
    body.className = "message-body";
    body.textContent = message.text;
    bubble.append(meta, body);
    container.append(bubble);
  });
  container.scrollTop = container.scrollHeight;
}

async function toggleCamera() {
  if (cameraStream) {
    clearTimeout(detectionTimer);
    detectionTimer = 0;
    faceLandmarker?.close();
    faceLandmarker = null;
    lastFaceDetected = null;
    cameraStream.getTracks().forEach((track) => track.stop());
    cameraStream = null;
    $("#camera-video").srcObject = null;
    $("#camera-video").hidden = true;
    $("#camera-placeholder").hidden = false;
    $("#camera-live").hidden = true;
    $("#camera-toggle").innerHTML = "<span>◉</span> Attiva fotocamera e IA";
    render();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    showToast("Fotocamera non disponibile. Apri l’app con Safari su una connessione HTTPS.");
    return;
  }
  try {
    $("#camera-toggle").disabled = true;
    $("#camera-toggle").innerHTML = "<span>◉</span> Avvio fotocamera…";
    cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: false });
    $("#camera-video").srcObject = cameraStream;
    $("#camera-video").hidden = false;
    $("#camera-placeholder").hidden = true;
    $("#camera-live").hidden = false;
    await $("#camera-video").play();
    $("#camera-toggle").innerHTML = "<span>◉</span> Disattiva fotocamera e IA";
    $("#ai-presence").textContent = "IA sul dispositivo: caricamento del modello…";
    const version = "0.10.22";
    visionModule = await import(`https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${version}/vision_bundle.mjs`);
    const visionFiles = await visionModule.FilesetResolver.forVisionTasks(`https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${version}/wasm`);
    const modelAssetPath = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/latest/face_landmarker.task";
    const modelOptions = {
      runningMode: "VIDEO",
      numFaces: 1,
      outputFaceBlendshapes: false,
      outputFacialTransformationMatrixes: false
    };
    try {
      faceLandmarker = await visionModule.FaceLandmarker.createFromOptions(visionFiles, {
        ...modelOptions,
        baseOptions: { modelAssetPath, delegate: "GPU" }
      });
    } catch {
      faceLandmarker = await visionModule.FaceLandmarker.createFromOptions(visionFiles, {
        ...modelOptions,
        baseOptions: { modelAssetPath, delegate: "CPU" }
      });
    }
    const detectFace = () => {
      if (!cameraStream || !faceLandmarker) return;
      const video = $("#camera-video");
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        const result = faceLandmarker.detectForVideo(video, performance.now());
        lastFaceDetected = result.faceLandmarks.length > 0;
        $("#ai-presence").textContent = lastFaceDetected
          ? "IA sul dispositivo: volto visibile"
          : "IA sul dispositivo: volto non rilevato";
      }
      detectionTimer = window.setTimeout(detectFace, 450);
    };
    detectFace();
    render();
  } catch (error) {
    console.error("On-device face detection could not start", error);
    cameraStream?.getTracks().forEach((track) => track.stop());
    cameraStream = null;
    faceLandmarker?.close();
    faceLandmarker = null;
    $("#camera-video").srcObject = null;
    $("#camera-video").hidden = true;
    $("#camera-placeholder").hidden = false;
    $("#camera-live").hidden = true;
    $("#camera-toggle").innerHTML = "<span>◉</span> Attiva fotocamera e IA";
    $("#ai-presence").textContent = "IA sul dispositivo: non disponibile";
    showToast(error.name === "NotAllowedError"
      ? "Consenti la fotocamera in Safari. L’analisi IA richiede anche una connessione internet."
      : "Fotocamera o modello IA non disponibile. Controlla la connessione e riprova.");
  } finally {
    $("#camera-toggle").disabled = false;
  }
}

$("#switch-role").addEventListener("click", switchRole);
$("#account-action").addEventListener("click", () => signOutConnectedAccount().catch(handleConnectedError));
$("#role-banner-switch").addEventListener("click", switchRole);
$("#auth-form").addEventListener("submit", submitAuthentication);
$("#auth-toggle").addEventListener("click", () => setAuthMode(authMode === "login" ? "signup" : "login"));
$("#auth-role").addEventListener("change", () => {
  $("#invite-field").hidden = $("#auth-role").value !== "child";
});
$("#copy-family-invite").addEventListener("click", () => copyInviteCode(connectedInviteCode));
$("#copy-family-invite-mobile").addEventListener("click", () => copyInviteCode(connectedInviteCode));
$("#copy-invite").addEventListener("click", () => copyInviteCode($("#invite-code").textContent));
$("#request-session").addEventListener("click", requestSession);
$("#approve-request").addEventListener("click", approveRequest);
$("#deny-request").addEventListener("click", () => {
  if (appIsConnected()) {
    supabaseClient.rpc("decide_game_session", { p_session_id: state.session.id, p_approved: false })
      .then(({ error }) => { if (error) throw error; return refreshConnectedData(); })
      .then(() => { render(); showToast("Richiesta rifiutata."); })
      .catch(handleConnectedError);
    return;
  }
  state.requestPending = false;
  state.session = null;
  state.messages.push({ from: "parent", text: "Per ora non è un buon momento. Ne parliamo tra poco?", at: Date.now() });
  saveState();
  render();
  showToast("Richiesta rifiutata.");
});
$("#pause-session").addEventListener("click", togglePause);
$("#end-session").addEventListener("click", finalizeSession);
$("#end-parent-session").addEventListener("click", finalizeSession);
$("#save-limit").addEventListener("click", () => {
  if (appIsConnected()) {
    saveConnectedLimit().catch(handleConnectedError);
    return;
  }
  const limit = Number($("#time-limit").value);
  if (!Number.isInteger(limit) || limit < 5 || limit > 360) {
    showToast("Scegli un limite tra 5 e 360 minuti.");
    return;
  }
  state.limitMinutes = limit;
  saveState();
  render();
  showToast(`Limite aggiornato a ${limit} minuti.`);
});
$("#camera-toggle").addEventListener("click", toggleCamera);
$("#enable-notifications").addEventListener("click", async () => {
  if (!("Notification" in window)) {
    showToast("Le notifiche non sono supportate da questo browser.");
    return;
  }
  try {
    const permission = await Notification.requestPermission();
    state.notificationsEnabled = permission === "granted";
    if (!appIsConnected()) saveState();
    showToast(state.notificationsEnabled ? "Notifiche attivate su questo dispositivo." : "Notifiche non attivate. Gli avvisi restano visibili nell’app.");
  } catch (error) {
    handleConnectedError(error);
  }
});
$("#chat-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $("#chat-input");
  const text = input.value.trim();
  if (!text) return;
  if (appIsConnected()) {
    input.disabled = true;
    supabaseClient.from("family_messages").insert({
      family_id: connectedFamilyId,
      sender_id: connectedUser.id,
      body: text
    }).then(({ error }) => {
      if (error) throw error;
      input.value = "";
      return refreshConnectedData();
    }).then(renderMessages).catch(handleConnectedError).finally(() => { input.disabled = false; });
    return;
  }
  state.messages.push({ from: state.role, text, at: Date.now() });
  input.value = "";
  saveState();
  renderMessages();
});
document.querySelectorAll(".nav-link").forEach((link) => link.addEventListener("click", () => {
  document.querySelectorAll(".nav-link").forEach((item) => item.classList.remove("active"));
  link.classList.add("active");
}));

const now = new Date();
$("#today-label").textContent = now.toLocaleDateString("it-IT", { weekday: "long", day: "numeric", month: "long" }).toUpperCase();
render();
setInterval(() => {
  const before = state.session?.status;
  render();
  if (state.session?.status !== before || state.session?.status !== lastTickState) lastTickState = state.session?.status || "";
}, 1000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) render(); });
window.addEventListener("pagehide", () => {
  clearTimeout(detectionTimer);
  cameraStream?.getTracks().forEach((track) => track.stop());
  faceLandmarker?.close();
});
if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => showToast("Modalità offline non disponibile in questo momento.")));
}
initializeSupabase();
