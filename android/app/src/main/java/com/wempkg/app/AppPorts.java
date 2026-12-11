package com.wempkg.app;

/**
 * 本地服务端口。
 *
 * 主线 JS 版（com.wempkg.app 时代）固定用 3090（主界面）/ 3091（下载中心）。
 * 这个包（com.wempkg.rs.app）要能和主线同时装在一台手机上，端口必须错开，
 * 否则两个 Node 进程会抢同一个端口：后起的那个 bind 失败，WebView 却连到
 * 先起的那个，界面串台，点「退出」还会把对方进程的 /api/shutdown 打掉。
 *
 * 端口经 JNI（shim.cpp）写进 PORT / WE_MPKG_DLHUB_PORT 环境变量，交给 Node 侧读取，
 * Java 侧只用这里的一份常量（MainActivity / KeepAliveService / NodeRunner 共用）。
 */
public final class AppPorts {
    /** 主界面（wempkg serve） */
    public static final int WEB = 3092;
    /** 下载中心（dlhub） */
    public static final int HUB = 3093;
    /**
     * 远程模式连电脑时，地址没写端口的默认值。
     *
     * 电脑端 `npm start` 用的是 src/config.js 里的 PORT（3090），和手机自己的 3092 不是一个值；
     * 远程地址补 3092 会指到一个没在监听的端口上，照样白等 connect timeout。
     */
    public static final int REMOTE = 3090;

    private AppPorts() {}
}
