package app.jai.nativeplugin;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.browser.customtabs.CustomTabsIntent;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

// The phone's native half on Android, the twin of JaiNativePlugin.swift: streamed fetch, a listener on 127.0.0.1, an in-app
// browser tab and Keystore-sealed values. Nothing here logs a URL, a header or a value.
@CapacitorPlugin(name = "JaiNative")
public class JaiNativePlugin extends Plugin {
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private final Map<String, HttpURLConnection> running = new ConcurrentHashMap<>();
    // Fetches cancelled before their thread started.
    private final java.util.Set<String> cancelled = ConcurrentHashMap.newKeySet();
    private final Map<String, ServerSocket> listeners = new ConcurrentHashMap<>();
    private final Map<String, Socket> waiting = new ConcurrentHashMap<>();
    // True while a browser tab is open and no redirect has arrived: coming back to the app then means it was closed.
    private volatile boolean unanswered;

    // The back button

    private OnBackPressedCallback backCallback;

    // Capacitor's core does nothing with Android's back button, so it would leave the app from any screen. The screens push a history
    // entry for a page over a tab (src/ui/nav.ts), so back goes back in the web view's history, and from the first entry falls through
    // to the system, which leaves the app.
    @Override
    public void load() {
        backCallback = new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView web = getBridge().getWebView();
                if (web != null && web.canGoBack()) {
                    web.goBack();
                    return;
                }
                setEnabled(false);
                getActivity().getOnBackPressedDispatcher().onBackPressed();
            }
        };
        getActivity().getOnBackPressedDispatcher().addCallback(getActivity(), backCallback);
    }

    // fetch

    @PluginMethod
    public void fetchStart(PluginCall call) {
        String id = call.getString("id");
        String url = call.getString("url");
        if (id == null || url == null) {
            call.reject("bad request");
            return;
        }
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            call.reject("bad request");
            return;
        }
        String method = call.getString("method", "GET");
        String body = call.getString("body");
        JSObject headers = call.getObject("headers", new JSObject());
        boolean strict = Boolean.TRUE.equals(call.getBoolean("strict", false));
        pool.execute(() -> run(id, url, method, headers, body, strict));
        call.resolve();
    }

    @PluginMethod
    public void fetchCancel(PluginCall call) {
        String id = call.getString("id", "");
        HttpURLConnection connection = running.remove(id);
        if (connection != null) pool.execute(connection::disconnect);
        else cancelled.add(id);
        call.resolve();
    }

    private void run(String id, String url, String method, JSObject headers, String body, boolean strict) {
        HttpURLConnection connection = null;
        try {
            if (cancelled.remove(id)) return;
            connection = (HttpURLConnection) new URL(url).openConnection();
            running.put(id, connection);
            connection.setConnectTimeout(30000);
            connection.setReadTimeout(300000);
            if (cancelled.remove(id)) {
                connection.disconnect();
                return;
            }
            connection.setInstanceFollowRedirects(!strict);
            connection.setRequestMethod(method);
            for (Iterator<String> names = headers.keys(); names.hasNext(); ) {
                String name = names.next();
                connection.setRequestProperty(name, headers.getString(name));
            }
            if (body != null) {
                connection.setDoOutput(true);
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(body.getBytes(StandardCharsets.UTF_8));
                }
            }
            int status = connection.getResponseCode();
            JSObject received = new JSObject();
            for (Map.Entry<String, List<String>> header : connection.getHeaderFields().entrySet()) {
                if (header.getKey() != null) received.put(header.getKey(), String.join(", ", header.getValue()));
            }
            JSObject response = event(id, "response");
            response.put("status", status);
            response.put("headers", received);
            notifyListeners("http", response);
            try (InputStream in = status >= 400 ? connection.getErrorStream() : connection.getInputStream()) {
                byte[] buffer = new byte[16384];
                for (int n; in != null && (n = in.read(buffer)) != -1; ) {
                    JSObject chunk = event(id, "chunk");
                    chunk.put("data", Base64.encodeToString(Arrays.copyOf(buffer, n), Base64.NO_WRAP));
                    notifyListeners("http", chunk);
                }
            }
            notifyListeners("http", event(id, "end"));
        } catch (Exception error) {
            JSObject failed = event(id, "error");
            failed.put("message", error.getClass().getSimpleName());
            notifyListeners("http", failed);
        } finally {
            running.remove(id);
            if (connection != null) connection.disconnect();
        }
    }

    private static JSObject event(String id, String kind) {
        JSObject event = new JSObject();
        event.put("id", id);
        event.put("kind", kind);
        return event;
    }

    // loopback listener

    @PluginMethod
    public void listen(PluginCall call) {
        try {
            ServerSocket listener = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
            String server = UUID.randomUUID().toString();
            listeners.put(server, listener);
            pool.execute(() -> {
                while (!listener.isClosed()) {
                    try {
                        Socket socket = listener.accept();
                        pool.execute(() -> read(server, socket));
                    } catch (IOException closed) {
                        return;
                    }
                }
            });
            JSObject result = new JSObject();
            result.put("server", server);
            result.put("port", listener.getLocalPort());
            call.resolve(result);
        } catch (IOException error) {
            call.reject("could not listen on 127.0.0.1");
        }
    }

    private void read(String server, Socket socket) {
        try {
            ByteArrayOutputStream received = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            socket.setSoTimeout(15000);
            InputStream in = socket.getInputStream();
            while (!received.toString("ISO-8859-1").contains("\r\n\r\n")) {
                int n = in.read(buffer);
                if (n == -1 || received.size() > 65536) {
                    socket.close();
                    return;
                }
                received.write(buffer, 0, n);
            }
            String[] parts = received.toString("UTF-8").split("\r\n", 2)[0].split(" ");
            if (parts.length < 2) {
                socket.close();
                return;
            }
            String request = UUID.randomUUID().toString();
            waiting.put(request, socket);
            if (parts[1].contains("state=")) unanswered = false;
                        // The web view stops running JavaScript about a minute after the browser tab covers it, so the
            // provider's answer brings the app back to the front before it is handed over.
            if (parts[1].contains("state=")) getActivity().runOnUiThread(this::bringForward);
            JSObject data = new JSObject();
            data.put("server", server);
            data.put("request", request);
            data.put("method", parts[0]);
            data.put("url", parts[1]);
            notifyListeners("loopback", data);
        } catch (IOException ignored) {
            // A browser may open a connection and drop it unused.
        }
    }

    @PluginMethod
    public void respond(PluginCall call) {
        Socket socket = waiting.remove(call.getString("request", ""));
        int status = call.getInt("status", 200);
        String type = call.getString("type", "text/plain");
        byte[] body = call.getString("body", "").getBytes(StandardCharsets.UTF_8);
                if (socket != null) pool.execute(() -> {
            try (Socket open = socket) {
                OutputStream out = open.getOutputStream();
                out.write(("HTTP/1.1 " + status + " OK\r\nContent-Type: " + type + "; charset=utf-8\r\nContent-Length: "
                        + body.length + "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n")
                        .getBytes(StandardCharsets.UTF_8));
                out.write(body);
                out.flush();
            } catch (IOException ignored) {
                // The browser went away.
            }
        });
        call.resolve();
    }

    @PluginMethod
    public void stopListening(PluginCall call) {
        ServerSocket listener = listeners.remove(call.getString("server", ""));
        try {
            if (listener != null) listener.close();
        } catch (IOException ignored) {
            // Already closed.
        }
        call.resolve();
    }

    // in-app browser tab

    @PluginMethod
    public void openBrowser(PluginCall call) {
        Uri url = Uri.parse(call.getString("url", ""));
        if (!"http".equals(url.getScheme()) && !"https".equals(url.getScheme())) {
            call.reject("bad address");
            return;
        }
        getActivity().runOnUiThread(() -> {
            try {
                unanswered = true;
                getContext().startForegroundService(new Intent(getContext(), SignInService.class));
                new CustomTabsIntent.Builder().build().launchUrl(getActivity(), url);
                call.resolve();
            } catch (Exception error) {
                unanswered = false;
                getContext().stopService(new Intent(getContext(), SignInService.class));
                call.reject("no browser to open");
            }
        });
    }

    @PluginMethod
    public void closeBrowser(PluginCall call) {
        unanswered = false;
        getContext().stopService(new Intent(getContext(), SignInService.class));
        bringForward();
        call.resolve();
    }

    // Closes the browser tab by putting the app's own screen on top again.
    private void bringForward() {
        Intent back = new Intent(getContext(), getActivity().getClass());
        back.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        getActivity().startActivity(back);
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        // A back press the system took (the app stayed alive in the background) must not leave the callback off for the next time.
        if (backCallback != null) backCallback.setEnabled(true);
        getContext().stopService(new Intent(getContext(), SignInService.class));
        if (unanswered) {
            unanswered = false;
            notifyListeners("browserClosed", new JSObject());
        }
    }

    // values sealed with a Keystore key

    private SharedPreferences store() {
        return getContext().getSharedPreferences("jai.secrets", Context.MODE_PRIVATE);
    }

    private static SecretKey key() throws Exception {
        KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
        if (keys.containsAlias("jai")) return (SecretKey) keys.getKey("jai", null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder("jai", KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build());
        return generator.generateKey();
    }

    @PluginMethod
    public void secretSet(PluginCall call) {
        String name = call.getString("name");
        String value = call.getString("value");
        if (name == null || value == null) {
            call.reject("bad item");
            return;
        }
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key());
            byte[] sealed = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
            String item = Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + ":" + Base64.encodeToString(sealed, Base64.NO_WRAP);
            if (!store().edit().putString(name, item).commit()) throw new IOException();
            call.resolve();
        } catch (Exception error) {
            call.reject("Keystore write failed");
        }
    }

    @PluginMethod
    public void secretGet(PluginCall call) {
        try {
            String item = store().getString(call.getString("name", ""), null);
            if (item == null) {
                call.resolve();
                return;
            }
            String[] parts = item.split(":", 2);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
            JSObject result = new JSObject();
            result.put("value", new String(cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)), StandardCharsets.UTF_8));
            call.resolve(result);
        } catch (Exception error) {
            // The sealed value cannot be opened (the key is gone, for instance after a restore onto another device): it is nothing, not an error.
            store().edit().remove(call.getString("name", "")).commit();
            call.resolve();
        }
    }

    @PluginMethod
    public void secretDelete(PluginCall call) {
        if (store().edit().remove(call.getString("name", "")).commit()) call.resolve();
        else call.reject("Keystore delete failed");
    }

    // launch arguments and the self-test log

    @PluginMethod
    public void log(PluginCall call) {
        android.util.Log.i("JaiSelfTest", call.getString("text", ""));
        call.resolve();
    }

    @PluginMethod
    public void flags(PluginCall call) {
        // The self-test erases its own data, so it is honoured only in a debuggable build: the launch extra is open to any app on the device.
        boolean debuggable = (getContext().getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        String selftest = debuggable ? getActivity().getIntent().getStringExtra("selftest") : null;
        JSObject result = new JSObject();
        result.put("selftest", selftest == null ? "" : selftest);
        call.resolve(result);
    }
}
