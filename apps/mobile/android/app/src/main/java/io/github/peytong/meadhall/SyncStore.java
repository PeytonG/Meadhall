// SPDX-License-Identifier: AGPL-3.0-only
package io.github.peytong.meadhall;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * The background sync's sign-ins and progress, in the app's private storage. One entry per signed-in account (the
 * active one first), each with the newest notification time already shown. Cleared on sign-out.
 */
final class SyncStore {
    private static final String PREFS = "meadhall_background_sync";

    static final class Account {
        final String homeserverUrl;
        final String accessToken;
        final String userId;
        final String name;
        final long lastSeen;

        Account(String homeserverUrl, String accessToken, String userId, String name, long lastSeen) {
            this.homeserverUrl = homeserverUrl;
            this.accessToken = accessToken;
            this.userId = userId;
            this.name = name;
            this.lastSeen = lastSeen;
        }

        JSONObject toJson() throws JSONException {
            return new JSONObject()
                    .put("homeserver", homeserverUrl)
                    .put("token", accessToken)
                    .put("user", userId)
                    .put("name", name)
                    .put("last_ts", lastSeen);
        }

        static Account fromJson(JSONObject json) {
            String homeserver = json.optString("homeserver", "");
            String token = json.optString("token", "");
            String user = json.optString("user", "");
            if (homeserver.isEmpty() || token.isEmpty() || user.isEmpty()) return null;
            return new Account(homeserver, token, user, json.optString("name", user), json.optLong("last_ts", System.currentTimeMillis()));
        }
    }

    final List<Account> accounts;
    final boolean showMessageText;

    private SyncStore(List<Account> accounts, boolean showMessageText) {
        this.accounts = accounts;
        this.showMessageText = showMessageText;
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** Saves the accounts to check. Accounts already known keep their progress; new ones start from now. */
    static synchronized void save(Context context, List<Account> accounts, boolean showMessageText) {
        SyncStore current = load(context);
        JSONArray list = new JSONArray();
        for (Account account : accounts) {
            long lastSeen = System.currentTimeMillis();
            if (current != null) {
                for (Account known : current.accounts) {
                    if (known.userId.equals(account.userId)) lastSeen = known.lastSeen;
                }
            }
            try {
                list.put(new Account(account.homeserverUrl, account.accessToken, account.userId, account.name, lastSeen).toJson());
            } catch (JSONException ignored) {
                // Skipped; it is saved again next time the app starts the service.
            }
        }
        prefs(context).edit()
                .clear()
                .putString("accounts", list.toString())
                .putBoolean("show_text", showMessageText)
                .apply();
    }

    static synchronized SyncStore load(Context context) {
        SharedPreferences p = prefs(context);
        List<Account> accounts = new ArrayList<>();
        String saved = p.getString("accounts", null);
        if (saved != null) {
            try {
                JSONArray list = new JSONArray(saved);
                for (int index = 0; index < list.length(); index++) {
                    Account account = Account.fromJson(list.getJSONObject(index));
                    if (account != null) accounts.add(account);
                }
            } catch (JSONException ignored) {
                // Unreadable: treated as signed out until the app starts the service again.
            }
        } else if (p.getString("homeserver", null) != null && p.getString("token", null) != null && p.getString("user", null) != null) {
            // Saved by Meadhall 0.5.4 or earlier (one account).
            String user = p.getString("user", "");
            accounts.add(new Account(p.getString("homeserver", ""), p.getString("token", ""), user, user, p.getLong("last_ts", System.currentTimeMillis())));
        }
        if (accounts.isEmpty()) return null;
        return new SyncStore(accounts, p.getBoolean("show_text", true));
    }

    private static synchronized void update(Context context, String userId, String token, Long lastSeen, boolean remove) {
        SyncStore current = load(context);
        if (current == null) return;
        JSONArray list = new JSONArray();
        for (int index = 0; index < current.accounts.size(); index++) {
            Account account = current.accounts.get(index);
            // No user given: the active account (always first).
            boolean match = userId == null ? index == 0 : account.userId.equals(userId);
            if (match && remove) continue;
            Account next = match
                    ? new Account(account.homeserverUrl, token != null ? token : account.accessToken, account.userId, account.name, lastSeen != null ? lastSeen : account.lastSeen)
                    : account;
            try {
                list.put(next.toJson());
            } catch (JSONException ignored) {
                // Dropped; saved again next time the app starts the service.
            }
        }
        prefs(context).edit().putString("accounts", list.toString()).apply();
    }

    static void updateToken(Context context, String userId, String accessToken) {
        update(context, userId, accessToken, null, false);
    }

    static void setLastSeen(Context context, String userId, long ts) {
        update(context, userId, null, ts, false);
    }

    /** An account whose sign-in stopped working (signed out elsewhere): no longer checked. */
    static void remove(Context context, String userId) {
        update(context, userId, null, null, true);
    }

    static void clear(Context context) {
        prefs(context).edit().clear().apply();
    }
}
