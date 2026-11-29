package com.wempkg.app.ui

/** Compose 界面需要用到、但只有 Java 外壳才做得到的动作（拉起壁纸引擎、系统文件选择器等） */
interface NativeHost {
    fun openMpkg(path: String): String
    fun openFile(path: String): String
    fun pickFolder()
    fun openSetup()
}

object Native {
    @Volatile
    private var host: NativeHost? = null

    @JvmStatic
    fun install(h: NativeHost?) {
        host = h
    }

    fun get(): NativeHost? = host
}
