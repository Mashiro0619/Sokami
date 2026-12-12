package com.mashiro.sokami.localtools;

/**
 * AIDL contract for Sokami's Shizuku Shell-UID (uid 2000) UserService.
 * Runs in a separate shell-privileged process managed by Shizuku so trusted VirtualDisplays,
 * per-display WakeLocks, IME isolation, task movement, and shell commands execute safely.
 * Inspired by DSH-Android (Apache-2.0).
 */
interface ISokamiShellService {
    void destroy() = 16777114;
    String exec(String cmd, long timeoutMs) = 1;
    int createDisplay(int width, int height, int dpi) = 2;
    void releaseDisplay(int displayId) = 3;
    byte[] captureDisplay(int displayId, int maxWidth) = 4;
    int frameBlank(int displayId) = 5;
    String tasks() = 6;
    boolean moveTask(int taskId, int displayId) = 7;
    String lastDisplayError() = 8;
    boolean wakeDisplay(int displayId) = 9;
    int displayFlags(int displayId) = 10;
    String trustedDisplayDenied() = 11;
}
