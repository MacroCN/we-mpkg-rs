package com.wempkg.app.ui

/** Compose 界面需要用到、但只有 Java 外壳才做得到的动作（拉起壁纸引擎、系统文件选择器等） */
interface NativeHost {
    fun openMpkg(path: String): String
    fun openFile(path: String): String
    fun pickFolder()
    fun openSetup()
    fun importToken(text: String): String
    fun quitApp()

    /** 当前应连接的服务地址（本地 127.0.0.1 或上次配置的远程地址） */
    fun initialUrl(): String
    fun startLocal()
    fun startRemote(url: String, token: String)
    fun allFilesAccess(): Boolean
    fun requestAllFiles()
}

object Native {
    @Volatile
    private var host: NativeHost? = null

    /** 系统目录选择器回来后的回调（Compose 设置页用它把新目录写回服务） */
    @Volatile
    var onOutputDir: ((String) -> Unit)? = null

    @JvmStatic
    fun notifyOutputDir(path: String) {
        onOutputDir?.invoke(path)
    }

    @JvmStatic
    fun install(h: NativeHost?) {
        host = h
    }

    fun get(): NativeHost? = host
}
