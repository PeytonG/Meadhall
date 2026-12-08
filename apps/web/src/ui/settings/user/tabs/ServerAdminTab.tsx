// SPDX-License-Identifier: AGPL-3.0-only
// Settings -> Server admin (server admins only): what Synapse-Admin does, inside Meadhall, in sections: overview,
// users (create, import/export, details in admin/AdminSections.tsx), rooms, users' media, reported events, room
// directory, federation, registration tokens and server notices. Every action goes through the Synapse Admin API, which rejects non-admins.
import React, { useCallback, useEffect, useState } from "react";
import type { MatrixClient } from "matrix-js-sdk/src/matrix";

import {
    createRegistrationToken,
    createUserAccount,
    deactivateUser,
    deleteRegistrationToken,
    generatePassword,
    isServerAdmin,
    isServerNoticesDisabled,
    listActiveUserIds,
    listRegistrationTokens,
    parseNoticeRecipients,
    resetUserPassword,
    sendServerNotice,
    setUserAdmin,
    type RegistrationToken,
} from "../../../../core/admin/synapseAdmin";
import { downloadText, listUsersFiltered, parseUsersCsv, toCsv, updateUser, type AdminUserRow } from "../../../../core/admin/synapseAdminMore";
import { thumbnailFromMxc } from "../../../adapters/media";
import { DirectorySection, FederationSection, MediaSection, OverviewSection, ReportedEventsSection, RoomsSection, UserDetail } from "../admin/AdminSections";
import { Avatar } from "../../../components/Avatar";

interface ServerAdminTabProps {
    client: MatrixClient;
    onToast: (toast: { type: "success" | "error" | "info"; message: string }) => void;
}

function errorText(error: unknown): string {
    const data = (error as { data?: { error?: unknown } }).data;
    if (typeof data?.error === "string") return data.error;
    return error instanceof Error ? error.message : String(error);
}

async function copy(text: string): Promise<void> {
    await navigator.clipboard?.writeText(text);
}

function formatExpiry(expiry: number | null): string {
    if (!expiry) return "Never";
    return expiry < Date.now() ? "Expired" : new Date(expiry).toLocaleDateString();
}

function TokensSection({ client, onToast }: ServerAdminTabProps): React.ReactElement {
    const [tokens, setTokens] = useState<RegistrationToken[] | null>(null);
    const [uses, setUses] = useState("1");
    const [days, setDays] = useState("7");
    const [custom, setCustom] = useState("");
    const [busy, setBusy] = useState(false);
    const [created, setCreated] = useState<string | null>(null);

    const reload = useCallback(async () => {
        try {
            setTokens(await listRegistrationTokens(client));
        } catch (error) {
            onToast({ type: "error", message: `Couldn't load tokens: ${errorText(error)}` });
        }
    }, [client, onToast]);
    useEffect(() => void reload(), [reload]);

    const create = async (): Promise<void> => {
        setBusy(true);
        try {
            const usesAllowed = uses.trim() ? Math.max(1, Number(uses)) : null;
            const expiresInDays = days.trim() ? Math.max(1, Number(days)) : null;
            const token = await createRegistrationToken(client, { usesAllowed, expiresInDays, token: custom });
            setCreated(token.token);
            setCustom("");
            await reload();
        } catch (error) {
            onToast({ type: "error", message: `Couldn't create the token: ${errorText(error)}` });
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="settings-section-card" data-testid="admin-tokens">
            <h3>Registration tokens</h3>
            <p className="settings-tab-description">Invite codes people enter on the Register screen to create an account.</p>
            <div className="admin-form-row">
                <label className="settings-field">
                    Uses (blank = unlimited)
                    <input type="number" min={1} value={uses} onChange={(event) => setUses(event.target.value)} />
                </label>
                <label className="settings-field">
                    Expires after days (blank = never)
                    <input type="number" min={1} value={days} onChange={(event) => setDays(event.target.value)} />
                </label>
                <label className="settings-field">
                    Custom token (optional)
                    <input type="text" value={custom} onChange={(event) => setCustom(event.target.value)} placeholder="Random if blank" />
                </label>
                <button type="button" className="settings-button" disabled={busy} onClick={() => void create()}>
                    Create token
                </button>
            </div>
            {created ? (
                <div className="admin-created" role="status">
                    New token: <code data-testid="admin-new-token">{created}</code>
                    <button type="button" className="settings-button settings-button-secondary" onClick={() => void copy(created).then(() => onToast({ type: "success", message: "Token copied." }))}>
                        Copy
                    </button>
                </div>
            ) : null}
            <div className="admin-table" role="table" aria-label="Registration tokens">
                {tokens === null ? (
                    <p className="settings-tab-description">Loading...</p>
                ) : tokens.length === 0 ? (
                    <p className="settings-tab-description">No tokens yet.</p>
                ) : (
                    tokens.map((token) => (
                        <div key={token.token} className="admin-row" role="row">
                            <code className="admin-row-main">{token.token}</code>
                            <span className="admin-row-meta">
                                Used {token.completed}
                                {token.uses_allowed !== null ? ` of ${token.uses_allowed}` : ""} · Expires {formatExpiry(token.expiry_time)}
                            </span>
                            <button type="button" className="settings-button settings-button-secondary" onClick={() => void copy(token.token).then(() => onToast({ type: "success", message: "Token copied." }))}>
                                Copy
                            </button>
                            <button
                                type="button"
                                className="settings-button settings-button-danger"
                                onClick={() => {
                                    if (!window.confirm(`Delete token ${token.token}? It stops working immediately.`)) return;
                                    void deleteRegistrationToken(client, token.token)
                                        .then(reload)
                                        .catch((error) => onToast({ type: "error", message: errorText(error) }));
                                }}
                            >
                                Delete
                            </button>
                        </div>
                    ))
                )}
            </div>
        </div>
    );
}

function UsersSection({ client, onToast }: ServerAdminTabProps): React.ReactElement {
    const [search, setSearch] = useState("");
    const [users, setUsers] = useState<AdminUserRow[] | null>(null);
    const [filters, setFilters] = useState({ guests: false, deactivated: true, locked: true });
    const [detail, setDetail] = useState<string | null>(null);
    const [importing, setImporting] = useState<string | null>(null);
    const [newUser, setNewUser] = useState({ username: "", displayName: "", password: generatePassword() });
    const [reveal, setReveal] = useState<{ userId: string; password: string } | null>(null);
    // The password reset form open under one user (an in-page form: the desktop app has no window.prompt).
    const [resetting, setResetting] = useState<{ userId: string; password: string; logout: boolean } | null>(null);
    const ownUserId = client.getUserId();
    // Users ticked for a bulk action (never your own account).
    const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
    const [bulkProgress, setBulkProgress] = useState<string | null>(null);

    const reload = useCallback(async (term: string) => {
        try {
            const next = (await listUsersFiltered(client, { search: term, limit: 100, ...filters })).users;
            setUsers(next);
            // Keep only ticks for users still listed and still selectable (deactivated since: dropped).
            setSelected((current) => new Set(next.filter((user) => user.name !== ownUserId && !user.deactivated && current.has(user.name)).map((user) => user.name)));
        } catch (error) {
            onToast({ type: "error", message: `Couldn't load users: ${errorText(error)}` });
        }
    }, [client, onToast, filters, ownUserId]);
    useEffect(() => {
        const timer = window.setTimeout(() => void reload(search), 200);
        return () => window.clearTimeout(timer);
    }, [reload, search]);

    const act = async (action: () => Promise<void>, done: string): Promise<void> => {
        try {
            await action();
            onToast({ type: "success", message: done });
            await reload(search);
        } catch (error) {
            onToast({ type: "error", message: errorText(error) });
        }
    };

    // Like the row actions: never your own account, nothing for deactivated accounts.
    const selectable = (users ?? []).filter((user) => user.name !== ownUserId && !user.deactivated);
    const toggleSelected = (userId: string, on: boolean): void =>
        setSelected((current) => {
            const next = new Set(current);
            if (on) next.add(userId);
            else next.delete(userId);
            return next;
        });

    // One action for every ticked user that it applies to; a summary toast says how many worked.
    const bulk = async (kind: "lock" | "unlock" | "deactivate"): Promise<void> => {
        const targets = selectable.filter(
            (user) => selected.has(user.name) && (kind === "deactivate" || user.locked === (kind === "unlock")),
        );
        if (targets.length === 0) {
            onToast({ type: "error", message: `None of the selected users can be ${kind === "deactivate" ? "deactivated" : `${kind}ed`}.` });
            return;
        }
        if (kind === "deactivate" && !window.confirm(`Deactivate ${targets.length} account${targets.length === 1 ? "" : "s"}? They can't sign in again. This can't be undone here.`)) return;
        let failed = 0;
        for (const [index, user] of targets.entries()) {
            setBulkProgress(`Working on ${index + 1} of ${targets.length}…`);
            try {
                if (kind === "deactivate") await deactivateUser(client, user.name);
                else await updateUser(client, user.name, { locked: kind === "lock" });
            } catch {
                failed += 1;
            }
        }
        setBulkProgress(null);
        const done = targets.length - failed;
        const verb = kind === "deactivate" ? "Deactivated" : kind === "lock" ? "Locked" : "Unlocked";
        onToast({
            type: failed ? "error" : "success",
            message: `${verb} ${done} account${done === 1 ? "" : "s"}.${failed ? ` ${failed} failed.` : ""}`,
        });
        setSelected(new Set());
        await reload(search);
    };

    // CSV import: accounts in Synapse-Admin's format; a missing password gets a generated one (listed afterwards).
    const importCsv = async (text: string): Promise<void> => {
        const rows = parseUsersCsv(text);
        if (rows.length === 0) throw new Error("No users in the file.");
        if (!window.confirm(`Create ${rows.length} account${rows.length === 1 ? "" : "s"}?`)) return;
        const lines: string[] = [];
        for (const [index, row] of rows.entries()) {
            setImporting(`Creating ${index + 1} of ${rows.length}…`);
            const password = row.password ?? generatePassword();
            try {
                const userId = await createUserAccount(client, { username: row.username, password, displayName: row.displayname });
                if (row.admin) await updateUser(client, userId, { admin: true });
                lines.push(`${userId},${row.password ? "(from the file)" : password}`);
            } catch (error) {
                lines.push(`${row.username},FAILED: ${errorText(error)}`);
            }
        }
        downloadText("imported-accounts.csv", `user,password\r\n${lines.join("\r\n")}`);
        onToast({ type: "success", message: "Import finished: imported-accounts.csv lists the results and new passwords." });
        await reload(search);
    };

    if (detail) return <UserDetail client={client} onToast={onToast} userId={detail} onBack={() => (setDetail(null), void reload(search))} />;
    return (
        <div className="settings-section-card" data-testid="admin-users">
            <h3>Users</h3>
            <div className="admin-form-row">
                <label className="settings-field">
                    Username
                    <input type="text" value={newUser.username} onChange={(event) => setNewUser({ ...newUser, username: event.target.value })} placeholder="alice" />
                </label>
                <label className="settings-field">
                    Display name (optional)
                    <input type="text" value={newUser.displayName} onChange={(event) => setNewUser({ ...newUser, displayName: event.target.value })} />
                </label>
                <label className="settings-field">
                    Password
                    <input type="text" value={newUser.password} onChange={(event) => setNewUser({ ...newUser, password: event.target.value })} />
                </label>
                <button
                    type="button"
                    className="settings-button"
                    disabled={!newUser.username.trim() || newUser.password.length < 8}
                    onClick={() =>
                        void createUserAccount(client, newUser)
                            .then((userId) => {
                                setReveal({ userId, password: newUser.password });
                                setNewUser({ username: "", displayName: "", password: generatePassword() });
                                return reload(search);
                            })
                            .catch((error) => onToast({ type: "error", message: errorText(error) }))
                    }
                >
                    Create account
                </button>
            </div>
            {reveal ? (
                <div className="admin-created" role="status">
                    <span>
                        <strong>{reveal.userId}</strong>, password <code data-testid="admin-revealed-password">{reveal.password}</code>
                    </span>
                    <button type="button" className="settings-button settings-button-secondary" onClick={() => void copy(`${reveal.userId}\n${reveal.password}`).then(() => onToast({ type: "success", message: "Copied." }))}>
                        Copy
                    </button>
                    <button type="button" className="settings-button settings-button-secondary" onClick={() => setReveal(null)}>
                        Done
                    </button>
                </div>
            ) : null}
            <div className="admin-toolbar">
                {(["guests", "deactivated", "locked"] as const).map((key) => (
                    <label key={key} className="settings-toggle">
                        <input type="checkbox" checked={filters[key]} onChange={(event) => setFilters((current) => ({ ...current, [key]: event.target.checked }))} />
                        Show {key === "guests" ? "guests" : key === "deactivated" ? "deactivated users" : "locked users"}
                    </label>
                ))}
                <button
                    type="button"
                    className="settings-button settings-button-secondary"
                    disabled={!users?.length}
                    onClick={() =>
                        downloadText(
                            "users.csv",
                            toCsv(
                                (users ?? []).map((user) => ({
                                    id: user.name,
                                    displayname: user.displayname ?? "",
                                    guest: user.is_guest,
                                    admin: user.admin,
                                    deactivated: user.deactivated,
                                    locked: user.locked,
                                    erased: user.erased,
                                    user_type: user.user_type ?? "",
                                    created: new Date(user.creation_ts).toISOString(),
                                })),
                            ),
                        )
                    }
                >
                    Export
                </button>
                <label className="settings-button settings-button-secondary admin-file-button">
                    {importing ?? "CSV import"}
                    <input
                        type="file"
                        accept=".csv,text/csv"
                        disabled={importing !== null}
                        onChange={(event) => {
                            const file = event.target.files?.[0];
                            event.target.value = "";
                            if (!file) return;
                            void file
                                .text()
                                .then(importCsv)
                                .catch((error) => onToast({ type: "error", message: errorText(error) }))
                                .finally(() => setImporting(null));
                        }}
                    />
                </label>
            </div>
            <label className="settings-field">
                Search users
                <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Name or username" />
            </label>
            <div className="admin-toolbar" data-testid="admin-users-bulk">
                <label className="settings-toggle">
                    <input
                        type="checkbox"
                        checked={selectable.length > 0 && selectable.every((user) => selected.has(user.name))}
                        disabled={selectable.length === 0}
                        onChange={(event) => setSelected(event.target.checked ? new Set(selectable.map((user) => user.name)) : new Set())}
                    />
                    Select all
                </label>
                <span className="admin-row-meta" aria-live="polite">
                    {bulkProgress ?? `${selected.size} selected`}
                </span>
                <button type="button" className="settings-button settings-button-secondary" disabled={selected.size === 0 || bulkProgress !== null} onClick={() => void bulk("lock")}>
                    Lock
                </button>
                <button type="button" className="settings-button settings-button-secondary" disabled={selected.size === 0 || bulkProgress !== null} onClick={() => void bulk("unlock")}>
                    Unlock
                </button>
                <button type="button" className="settings-button settings-button-danger" disabled={selected.size === 0 || bulkProgress !== null} onClick={() => void bulk("deactivate")}>
                    Deactivate
                </button>
            </div>
            <div className="admin-table" role="table" aria-label="Users">
                {users === null ? (
                    <p className="settings-tab-description">Loading...</p>
                ) : (
                    users.map((user) => (
                        <div key={user.name} className={`admin-row${user.deactivated ? " is-deactivated" : ""}`} role="row" data-user-id={user.name}>
                            {user.name !== ownUserId && !user.deactivated ? (
                                <label className="settings-toggle admin-row-select">
                                    <input
                                        type="checkbox"
                                        aria-label={`Select ${user.name}`}
                                        checked={selected.has(user.name)}
                                        onChange={(event) => toggleSelected(user.name, event.target.checked)}
                                    />
                                </label>
                            ) : null}
                            <Avatar
                                className="admin-row-avatar"
                                name={user.displayname ?? user.name}
                                src={thumbnailFromMxc(client, user.avatar_url, 48, 48, "crop")}
                                seed={user.name}
                                userId={user.name}
                            />
                            <span className="admin-row-main">
                                <strong>{user.displayname ?? user.name}</strong>
                                <span className="admin-row-meta">
                                    {user.name}
                                    {user.admin ? " · Admin" : ""}
                                    {user.is_guest ? " · Guest" : ""}
                                    {user.locked ? " · Locked" : ""}
                                    {user.deactivated ? " · Deactivated" : ""}
                                    {user.erased ? " · Erased" : ""}
                                    {user.shadow_banned ? " · Shadow-banned" : ""}
                                    {user.creation_ts ? ` · Created ${new Date(user.creation_ts).toLocaleDateString()}` : ""}
                                </span>
                            </span>
                            <button type="button" className="settings-button settings-button-secondary" onClick={() => setDetail(user.name)}>
                                Details
                            </button>
                            {!user.deactivated ? (
                                <>
                                    <button
                                        type="button"
                                        className="settings-button settings-button-secondary"
                                        aria-expanded={resetting?.userId === user.name}
                                        onClick={() =>
                                            setResetting((current) =>
                                                current?.userId === user.name ? null : { userId: user.name, password: generatePassword(), logout: false },
                                            )
                                        }
                                    >
                                        Reset password
                                    </button>
                                    {user.name !== ownUserId ? (
                                        <>
                                            <button
                                                type="button"
                                                className="settings-button settings-button-secondary"
                                                onClick={() => void act(() => setUserAdmin(client, user.name, !user.admin), user.admin ? "Admin removed." : "Now a server admin.")}
                                            >
                                                {user.admin ? "Remove admin" : "Make admin"}
                                            </button>
                                            <button
                                                type="button"
                                                className="settings-button settings-button-danger"
                                                onClick={() => {
                                                    if (!window.confirm(`Deactivate ${user.name}? They can't sign in again. This can't be undone here.`)) return;
                                                    void act(() => deactivateUser(client, user.name), "Account deactivated.");
                                                }}
                                            >
                                                Deactivate
                                            </button>
                                        </>
                                    ) : null}
                                </>
                            ) : null}
                            {resetting?.userId === user.name ? (
                                <form
                                    className="admin-reset-form"
                                    onSubmit={(event) => {
                                        event.preventDefault();
                                        const { password, logout } = resetting;
                                        void act(() => resetUserPassword(client, user.name, password, logout), "Password reset.").then(() => {
                                            setReveal({ userId: user.name, password });
                                            setResetting(null);
                                        });
                                    }}
                                >
                                    <label className="settings-field">
                                        New password (at least 8 characters)
                                        <input
                                            type="text"
                                            value={resetting.password}
                                            onChange={(event) => setResetting({ ...resetting, password: event.target.value })}
                                            autoFocus
                                        />
                                    </label>
                                    <label className="settings-toggle">
                                        <input
                                            type="checkbox"
                                            checked={resetting.logout}
                                            onChange={(event) => setResetting({ ...resetting, logout: event.target.checked })}
                                        />
                                        Also sign them out of every device
                                    </label>
                                    <div className="settings-actions-row">
                                        <button type="submit" className="settings-button" disabled={resetting.password.length < 8}>
                                            Set password
                                        </button>
                                        <button type="button" className="settings-button settings-button-secondary" onClick={() => setResetting(null)}>
                                            Cancel
                                        </button>
                                    </div>
                                </form>
                            ) : null}
                        </div>
                    ))
                )}
            </div>
        </div>
    );
}

// Server notices, as in the Synapse admin page: a message from the server to everyone or to chosen users. They read
// it in a "Server notices" room they can't reply in.
function NoticesSection({ client, onToast }: ServerAdminTabProps): React.ReactElement {
    const [message, setMessage] = useState("");
    const [audience, setAudience] = useState<"everyone" | "users">("everyone");
    const [recipients, setRecipients] = useState("");
    const [progress, setProgress] = useState<string | null>(null);
    const [result, setResult] = useState<{ sent: number; failed: string[] } | null>(null);
    const [error, setError] = useState<string | null>(null);

    const send = async (): Promise<void> => {
        setError(null);
        setResult(null);
        const body = message.trim();
        if (!body) return;
        try {
            setProgress("Finding users...");
            const userIds = audience === "everyone" ? await listActiveUserIds(client) : parseNoticeRecipients(recipients, client.getDomain() ?? "");
            if (userIds.length === 0) {
                setError(audience === "everyone" ? "There are no active users." : "Enter at least one user.");
                return;
            }
            const who = audience === "everyone" ? `everyone on ${client.getDomain()} (${userIds.length} users)` : `${userIds.length} user${userIds.length === 1 ? "" : "s"}`;
            if (!window.confirm(`Send this server notice to ${who}?`)) return;
            let sent = 0;
            const failed: string[] = [];
            for (const [index, userId] of userIds.entries()) {
                setProgress(`Sending ${index + 1} of ${userIds.length}...`);
                try {
                    await sendServerNotice(client, userId, body);
                    sent += 1;
                } catch (sendError) {
                    if (isServerNoticesDisabled(sendError)) {
                        setError("Server notices aren't turned on for this server. Add a server_notices section to homeserver.yaml and restart Synapse.");
                        return;
                    }
                    failed.push(`${userId}: ${errorText(sendError)}`);
                }
            }
            setResult({ sent, failed });
            if (sent > 0) {
                setMessage("");
                onToast({ type: "success", message: `Server notice sent to ${sent} user${sent === 1 ? "" : "s"}.` });
            }
        } catch (loadError) {
            setError(errorText(loadError));
        } finally {
            setProgress(null);
        }
    };

    return (
        <div className="settings-section-card" data-testid="admin-notices">
            <h3>Server notices</h3>
            <p className="settings-tab-description">
                Send a message from the server, for maintenance or announcements. It arrives in a Server notices room people
                can't reply in.
            </p>
            <label className="settings-field">
                Message
                <textarea value={message} onChange={(event) => setMessage(event.target.value)} rows={4} disabled={progress !== null} />
            </label>
            <div className="settings-theme-row" role="radiogroup" aria-label="Send to">
                {(["everyone", "users"] as const).map((option) => (
                    <button
                        key={option}
                        type="button"
                        role="radio"
                        aria-checked={audience === option}
                        className={`settings-theme-button${audience === option ? " is-active" : ""}`}
                        onClick={() => setAudience(option)}
                        disabled={progress !== null}
                    >
                        {option === "everyone" ? "Everyone" : "Specific users"}
                    </button>
                ))}
            </div>
            {audience === "users" ? (
                <label className="settings-field">
                    Users (names or Matrix IDs, separated by commas)
                    <input type="text" value={recipients} onChange={(event) => setRecipients(event.target.value)} placeholder="alice, @bob:example.org" disabled={progress !== null} />
                </label>
            ) : null}
            <div className="settings-actions-row">
                <button type="button" className="settings-button" disabled={progress !== null || !message.trim()} onClick={() => void send()}>
                    {progress ?? "Send notice"}
                </button>
            </div>
            {error ? (
                <p className="settings-inline-error" role="alert">
                    {error}
                </p>
            ) : null}
            {result ? (
                <div role="status" data-testid="admin-notice-result">
                    <p className="settings-inline-note">
                        Sent to {result.sent} user{result.sent === 1 ? "" : "s"}.{result.failed.length > 0 ? ` ${result.failed.length} failed:` : ""}
                    </p>
                    {result.failed.length > 0 ? (
                        <ul className="logs-list">
                            {result.failed.map((line) => (
                                <li key={line}>{line}</li>
                            ))}
                        </ul>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}

type AdminSection = "overview" | "users" | "rooms" | "media" | "reports" | "directory" | "federation" | "tokens" | "notices";
const ADMIN_SECTIONS: Array<{ id: AdminSection; label: string }> = [
    { id: "overview", label: "Overview" },
    { id: "users", label: "Users" },
    { id: "rooms", label: "Rooms" },
    { id: "media", label: "Users' media" },
    { id: "reports", label: "Reported events" },
    { id: "directory", label: "Room directory" },
    { id: "federation", label: "Federation" },
    { id: "tokens", label: "Registration tokens" },
    { id: "notices", label: "Server notices" },
];

export function ServerAdminTab({ client, onToast }: ServerAdminTabProps): React.ReactElement {
    // Checked again here, so even a hand-crafted way into this tab shows nothing to non-admins.
    const [allowed, setAllowed] = useState<boolean | null>(null);
    const [section, setSection] = useState<AdminSection>("users");
    useEffect(() => {
        let cancelled = false;
        void isServerAdmin(client).then((admin) => {
            if (!cancelled) setAllowed(admin);
        });
        return () => {
            cancelled = true;
        };
    }, [client]);

    return (
        <div className="settings-tab">
            <h2 className="settings-tab-title">Server admin</h2>
            {allowed === null ? (
                <p className="settings-tab-description">Checking your permissions...</p>
            ) : !allowed ? (
                <p className="settings-tab-description">Only server admins can use this page.</p>
            ) : (
                <>
                    <p className="settings-tab-description">Manage {client.getDomain()}: everything Synapse-Admin does, inside Meadhall.</p>
                    <nav className="admin-sections" aria-label="Admin sections">
                        {ADMIN_SECTIONS.map((item) => (
                            <button
                                key={item.id}
                                type="button"
                                className={`admin-section-button${section === item.id ? " is-active" : ""}`}
                                aria-current={section === item.id ? "page" : undefined}
                                onClick={() => setSection(item.id)}
                            >
                                {item.label}
                            </button>
                        ))}
                    </nav>
                    {section === "overview" ? <OverviewSection client={client} onToast={onToast} /> : null}
                    {section === "users" ? <UsersSection client={client} onToast={onToast} /> : null}
                    {section === "rooms" ? <RoomsSection client={client} onToast={onToast} /> : null}
                    {section === "media" ? <MediaSection client={client} onToast={onToast} /> : null}
                    {section === "reports" ? <ReportedEventsSection client={client} onToast={onToast} /> : null}
                    {section === "directory" ? <DirectorySection client={client} onToast={onToast} /> : null}
                    {section === "federation" ? <FederationSection client={client} onToast={onToast} /> : null}
                    {section === "tokens" ? <TokensSection client={client} onToast={onToast} /> : null}
                    {section === "notices" ? <NoticesSection client={client} onToast={onToast} /> : null}
                </>
            )}
        </div>
    );
}
