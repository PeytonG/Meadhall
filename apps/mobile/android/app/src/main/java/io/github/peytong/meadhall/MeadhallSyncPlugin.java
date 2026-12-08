// SPDX-License-Identifier: AGPL-3.0-only
package io.github.peytong.meadhall;

import android.Manifest;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/** The web app's handle on background notifications (window.Capacitor.Plugins.MeadhallSync). */
@CapacitorPlugin(
        name = "MeadhallSync",
        permissions = { @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }) }
)
public final class MeadhallSyncPlugin extends Plugin {
    // A meadhall:// link that opened the app (a message or room link): kept until the web app asks for it, and
    // sent straight to it when the app is already open.
    private static String pendingLink;

    @Override
    public void load() {
        rememberLink(getActivity() != null ? getActivity().getIntent() : null);
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        if (rememberLink(intent)) {
            JSObject data = new JSObject();
            data.put("url", pendingLink);
            pendingLink = null;
            notifyListeners("openLink", data);
        }
    }

    private static boolean rememberLink(Intent intent) {
        Uri uri = intent != null ? intent.getData() : null;
        if (uri == null || !"meadhall".equals(uri.getScheme())) return false;
        pendingLink = uri.toString();
        return true;
    }

    @PluginMethod
    public void takePendingLink(PluginCall call) {
        JSObject result = new JSObject();
        result.put("url", pendingLink);
        pendingLink = null;
        call.resolve(result);
    }

    @PluginMethod
    public void start(PluginCall call) {
        String homeserver = call.getString("homeserverUrl");
        String token = call.getString("accessToken");
        String user = call.getString("userId");
        if (homeserver == null || token == null || user == null) {
            call.reject("homeserverUrl, accessToken and userId are required");
            return;
        }
        // The active account first, then the other signed-in accounts (Meadhall checks them all in the background).
        List<SyncStore.Account> accounts = new ArrayList<>();
        accounts.add(new SyncStore.Account(homeserver.replaceAll("/+$", ""), token, user, call.getString("accountName", user), 0));
        JSArray others = call.getArray("otherAccounts");
        if (others != null) {
            for (int index = 0; index < others.length(); index++) {
                JSONObject other = others.optJSONObject(index);
                if (other == null) continue;
                String otherHomeserver = other.optString("homeserverUrl", "");
                String otherToken = other.optString("accessToken", "");
                String otherUser = other.optString("userId", "");
                if (otherHomeserver.isEmpty() || otherToken.isEmpty() || otherUser.isEmpty() || otherUser.equals(user)) continue;
                accounts.add(new SyncStore.Account(otherHomeserver.replaceAll("/+$", ""), otherToken, otherUser, other.optString("name", otherUser), 0));
            }
        }
        SyncStore.save(getContext(), accounts, Boolean.TRUE.equals(call.getBoolean("showMessageText", true)));
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "afterPermission");
            return;
        }
        SyncService.start(getContext());
        call.resolve();
    }

    @PermissionCallback
    private void afterPermission(PluginCall call) {
        // Run the service either way; without permission Android just hides what it posts.
        SyncService.start(getContext());
        JSObject result = new JSObject();
        result.put("notifications", getPermissionState("notifications") == PermissionState.GRANTED);
        call.resolve(result);
    }

    @PluginMethod
    public void updateToken(PluginCall call) {
        String token = call.getString("accessToken");
        if (token != null) {
            SyncStore.updateToken(getContext(), null, token);
        }
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        SyncStore.clear(getContext());
        SyncService.stop(getContext());
        call.resolve();
    }
}
