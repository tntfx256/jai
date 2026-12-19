package app.jai.nativeplugin;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

// Keeps the process out of Android's freezer while the sign-in tab is in front: a frozen app cannot
// answer the redirect on 127.0.0.1.
public class SignInService extends Service {
    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        getSystemService(NotificationManager.class)
                .createNotificationChannel(new NotificationChannel("signin", "Sign-in", NotificationManager.IMPORTANCE_LOW));
        Notification notice = new Notification.Builder(this, "signin")
                .setContentTitle("Waiting for the sign-in")
                .setSmallIcon(android.R.drawable.ic_lock_lock)
                .build();
        if (Build.VERSION.SDK_INT >= 29) startForeground(1, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        else startForeground(1, notice);
        return START_NOT_STICKY;
    }

    @Override
    public void onTimeout(int startId, int type) {
        stopSelf();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
