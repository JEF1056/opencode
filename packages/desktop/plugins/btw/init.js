// /btw opens a durable side thread when enabled, otherwise a one-shot question.

const plugin = require("@opencode/plugin");
const machine = require("./machine");

let _panel = null;
function getPanel() {
    return _panel || (_panel = require("./panel"));
}

const INSTRUCTIONS =
    "The user is asking a quick side question about the conversation so far. Answer directly and concisely in markdown from what you already know. Do not call any tools and do not take any actions.";

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Sessions = ctx.GetService("Sessions");
    const Server = ctx.GetService("Server");
    const Layout = ctx.GetService("Layout");
    const System = ctx.GetService("System");
    const Toast = ctx.GetService("Toast");
    const Store = ctx.GetService("Store");
    const Composer = ctx.GetService("Composer");
    const chats = Store.SessionValue("chats", { chats: [] });
    const state = machine.new();
    // Window-half redraw signal: bumps only this plugin half's epoch without invalidating unrelated plugins.
    const changed = ctx.CreateSignal();
    function refresh() {
        changed.Fire();
    }
    // Ids handed out by this window, so two asks in one millisecond differ.
    let counter = 0;

    function saved(session) {
        const v = chats.Get(session);
        return v && typeof v === "object" && Array.isArray(v.chats) ? v.chats : [];
    }

    function update(session, f) {
        const list = [...saved(session)];
        f(list);
        chats.Set(session, { chats: list });
    }

    // Tabs whose answer or failure arrived while they were open but not shown (`model.ts`'s
    // `unread`), by `${session}\n${tab id}`.
    const unread = {};

    // A request's answer or failure. A closed tab or a superseded retry no longer runs
    // this attempt, so only a current attempt marks its tab.
    function settle(session, id, attempt, event) {
        const chat = state.sessions[session] && state.sessions[session][id];
        const current = chat != null && chat.status.kind === "running" && chat.status.attempt === attempt;
        dispatch(session, event);
        if (current && Layout.PanelState(id, session) !== "visible") {
            unread[`${session}\n${id}`] = true;
            refresh();
        }
    }

    function generate(session, id, attempt, question) {
        // No client deadline: the server ends a stalled request with the provider's timeouts and
        // answers it as a failure (`packages/gui-plugins/src/btw/model.ts`, `opencode#67674`).
        task.spawn(async () => {
            const res = await Server.RequestAsync("POST", `/api/session/${session}/generate`, {
                prompt: `${INSTRUCTIONS}\n\n${question}`,
            });
            if (!res.ok) {
                const message = res.error ? res.error.trim() : null;
                settle(session, id, attempt, {
                    type: "failed",
                    session,
                    id,
                    attempt,
                    failure: { reason: "error", message: message === "" ? null : message },
                });
                return;
            }
            const json = res.json || {};
            const text =
                json.data && typeof json.data === "object" && typeof json.data.text === "string"
                    ? json.data.text
                    : json.text;
            settle(session, id, attempt, {
                type: "succeeded",
                session,
                id,
                attempt,
                text: typeof text === "string" ? text : "",
                now: System.Now(),
            });
        });
    }

    function dispatch(session, event) {
        const before = state.sessions[session] && state.sessions[session][event.id];
        const effects = machine.step(state, event);
        if (before !== (state.sessions[session] && state.sessions[session][event.id])) {
            refresh();
        }
        for (const effect of effects) {
            if (effect.type === "persist-question") {
                const info = effect.info;
                update(session, (list) => {
                    list.push({
                        id: effect.id,
                        question: info.question,
                        agent: info.agent,
                        model: info.model,
                        created: info.created,
                    });
                });
            } else if (effect.type === "open-tab") {
                Layout.OpenPanel("main", { instance: effect.id });
            } else if (effect.type === "persist-answer") {
                update(session, (list) => {
                    for (const c of list) {
                        if (c.id === effect.id) {
                            c.answer = effect.answer;
                            c.duration = effect.duration;
                            if (effect.agent && effect.agent !== "") {
                                c.agent = effect.agent;
                            }
                            if (effect.model) {
                                c.model = effect.model;
                            }
                        }
                    }
                });
            } else if (effect.type === "delete-chat") {
                update(session, (list) => {
                    for (let i = list.length - 1; i >= 0; i--) {
                        if (list[i].id === effect.id) {
                            list.splice(i, 1);
                        }
                    }
                });
            } else if (effect.type === "generate") {
                generate(session, effect.id, effect.attempt, effect.question);
            }
        }
    }

    // The routed session's agent and the main thread's picker model, so /btw starts on the
    // model the user has picked, not the session's durable model (which only updates on send).
    /** @returns {[Session | null, string | null | undefined, object | null]} */
    function routed() {
        const s = Sessions.Routed();
        if (s == null || s.id === "") {
            return [null, null, null];
        }
        const picked = Composer.Model();
        const model = picked
            ? { providerID: picked.providerId, id: picked.modelId, ...(picked.variant ? { variant: picked.variant } : {}) }
            : s.modelId && s.modelId !== ""
              ? { providerID: s.providerId || "", id: s.modelId, variant: s.variant }
              : null;
        return [s, s.agent, model];
    }

    // Resolves the session owning chat `id`: this session, else the nearest ancestor that asked it
    // (a /btw tab anchored to its strip root across subagent navigation). Mirrors the controller's
    // owner for the one-shot path; its cross-server fallback needs Tabs/Servers this path lacks.
    const hasOwn = Object.prototype.hasOwnProperty;
    const MAX_PARENT_HOPS = 32;
    const owners = Object.create(null);
    function rememberOwner(id, sid) {
        if (id && sid && !hasOwn.call(owners, id)) {
            owners[id] = sid;
        }
    }
    function owner(session, id) {
        if (!session || !id) {
            return session;
        }
        if (hasOwn.call(owners, id)) {
            return owners[id];
        }
        if (machine.tab(state, saved(session), session, id) != null) {
            rememberOwner(id, session);
            return session;
        }
        const checked = Object.create(null);
        checked[session] = true;
        let cur = session;
        for (let i = 0; i < MAX_PARENT_HOPS && cur; i++) {
            const info = Sessions.Get(cur);
            const parent = info && info.parentId ? info.parentId : "";
            if (!parent || hasOwn.call(checked, parent)) {
                break;
            }
            checked[parent] = true;
            cur = parent;
            if (machine.tab(state, saved(cur), cur, id) != null) {
                rememberOwner(id, cur);
                return cur;
            }
        }
        return session;
    }

    const env = {
        I18n,
        Models: ctx.GetService("Models"),
        Theme: ctx.GetService("Theme"),
        System,
        state,
        saved,
        owner,
        copied: {},
        refresh,
        unread: (session, id) => unread[`${session}\n${id}`] === true,
        retry: (session, id) => {
            const [, agent, model] = routed();
            dispatch(session, {
                type: "retried",
                session,
                id,
                now: System.Now(),
                saved: machine.find(saved(session), id),
                agent,
                model,
            });
        },
    };

    const threads = require("./threads").create(ctx, env, unread);
    ctx.AddCommand({
        id: "ask",
        title: I18n.T("command.title"),
        description: I18n.T("thread.description"),
        group: I18n.T("category.session"),
        section: "session",
        slash: { name: "btw", arguments: true },
        hidden: true,
        requiresSession: true,
        run: async (input) => {
            const [session, agent, model] = routed();
            if (!session) return;
            // The composer's /btw expansion already merges pending quotes into `input`; the palette
            // and programmatic runs don't, so attach them here when the input carries none.
            const typed = (input || "").trim();
            const quoted = typed || !Composer.Quotable() ? [] : Composer.Quotes();
            const question = [...quoted, typed].filter(Boolean).join("\n\n");
            const flags = await Server.RequestAsync("GET", "/api/experimental/flag", null, {
                server: session.serverId, directory: session.directory,
            });
            if (flags.json?.data?.side_threads) {
                return threads.ask(session, question, model);
            }
            if (!flags.ok && flags.status !== 404) {
                Toast.Error(I18n.T("requestFailed"), flags.error);
                return;
            }
            if (question === "") {
                Toast.Info(I18n.T("question.required"));
                return null;
            }
            if (Sessions.Routed()?.id !== session.id) return;
            const now = System.Now();
            counter += 1;
            const id = `${now.toString(16)}${counter.toString(16).padStart(4, "0")}`;
            dispatch(session.id, {
                type: "asked",
                session: session.id,
                id,
                info: { question, created: now, agent, model },
            });
            return null;
        },
    });

    // One tab per question, titled by it.
    ctx.AddPanel({
        id: "main",
        title: I18n.T("tab.title"),
        icon: "comment",
        transient: true,
        // A narrow window's switcher tab, beside the conversation (`kind: "tab"`).
        mobile: { title: I18n.T("tab.title"), order: 20, kind: "tab", icon: "comment" },
        list: (session, open) => {
            const stored = saved(session);
            const tabs = [];
            for (const id of open) {
                const question = threads.title(session, id) ?? machine.tab(state, stored, session, id);
                if (question) {
                    tabs.push({ instance: id, title: question });
                }
            }
            return tabs;
        },
        render: (view, props) => {
            // Shown on screen, the tab's answer is read (`renderer.tsx`: `btw.seen` while the panel
            // is visible).
            const id = props.instance ?? "";
            const key = `${props.sessionId}\n${id}`;
            if (unread[key] && Layout.PanelState(id, props.sessionId) === "visible") {
                delete unread[key];
                task.defer(refresh);
            }
            if (threads.title(props.sessionId, id)) return threads.render(view, props);
            return getPanel().render(env, view, props);
        },
        label: (view, props) => getPanel().label(env, view, props, threads.title(props.sessionId, props.instance)),
        onFocus: (props) => threads.focus(props),
        onClose: (props) => {
            if (props.instance) {
                delete env.copied[props.instance];
                delete unread[`${props.sessionId}\n${props.instance}`];
                if (threads.close(props)) return;
                dispatch(props.sessionId, {
                    type: "removed",
                    session: props.sessionId,
                    id: props.instance,
                });
            }
        },
    });
});
