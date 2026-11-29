package com.wempkg.app.ui

/**
 * 标签中文名（对齐网页版 public/app.js 的 TAG_ZH）。
 * /api/filters 的 labels 是启动时抓官方中文页换来的，抓不到时这里兜底；
 * 顺序：接口 labels > 这张表 > 前缀规则 > 英文原名。
 */
internal val TAG_ZH: Map<String, String> = mapOf(
    "Video" to "视频",
    "Scene" to "场景",
    "Web" to "网页",
    "Everyone" to "全年龄",
    "Questionable" to "内容待定",
    "Mature" to "成人",
    "Abstract" to "抽象",
    "Animal" to "动物",
    "Anime" to "动漫",
    "Cartoon" to "卡通",
    "CGI" to "CG 渲染",
    "Cyberpunk" to "赛博朋克",
    "Fantasy" to "奇幻",
    "Game" to "游戏",
    "Girls" to "女性",
    "Guys" to "男性",
    "Landscape" to "风景",
    "Medieval" to "中世纪",
    "Memes" to "梗图",
    "MMD" to "MMD",
    "Music" to "音乐",
    "Nature" to "自然",
    "Pixel art" to "像素",
    "Relaxing" to "治愈",
    "Retro" to "复古",
    "Sci-Fi" to "科幻",
    "Sports" to "运动",
    "Technology" to "科技",
    "Television" to "影视",
    "Vehicle" to "载具",
    "Unspecified" to "未指定",
    "Approved" to "已审核",
    "Audio responsive" to "音频响应",
    "3D" to "3D",
    "Customizable" to "可定制",
    "Puppet Warp" to "木偶变形",
    "HDR" to "HDR",
    "Media Integration" to "媒体集成",
    "User Shortcut" to "快捷键",
    "Video Texture" to "视频纹理",
    "Asset Pack" to "素材包",
    "Wallpaper" to "壁纸",
    "Preset" to "预设",
    "Asset" to "素材",
    "Standard Definition" to "标清",
    "Ultrawide Standard Definition" to "超宽标清",
    "Other resolution" to "其它分辨率",
    "Dynamic resolution" to "动态分辨率",
    "Ultrawide" to "超宽",
    "Dual" to "双屏",
    "Triple" to "三屏",
    "Portrait" to "竖屏",
    "Particle" to "粒子",
    "Image" to "图像",
    "Sound" to "声音",
    "Model" to "模型",
    "Text" to "文字",
    "Sprite" to "序列帧",
    "Fullscreen" to "全屏",
    "Composite" to "合成",
    "Script" to "脚本",
    "Effect" to "特效",
    "Scripted Layer" to "脚本图层",
    "3D Model" to "3D 模型",
    "Audio Visualizer" to "音频可视化",
    "Background" to "背景",
    "Character" to "角色",
    "Clock" to "时钟",
    "Fire" to "火焰",
    "Interactive" to "交互",
    "Magic" to "魔法",
    "Post Processing" to "后处理",
    "Smoke" to "烟雾",
    "Space" to "太空",
    "Rain" to "雨",
    "Water" to "水",
    "Snow" to "雪",
    "Lightning" to "闪电",
    "Forest" to "森林",
    "City" to "城市",
    "Dark" to "暗黑",
    "Minimal" to "极简",
    "Underwater" to "水下",
    "Star" to "星空",
    "Ocean" to "海洋",
    "Clouds" to "云",
    "Sunset" to "日落",
    "Night" to "夜晚",
    "Daylight" to "白天",
    "No Animation" to "无动画",
    "Oversized" to "超大尺寸",
)

/** 分组名兜底（对齐网页版 GROUP_LABEL_KEY） */
internal val GROUP_ZH: Map<String, String> = mapOf(
    "Miscellaneous" to "其他特性",
    "Type" to "类型",
    "Age Rating" to "年龄分级",
    "Genre" to "题材",
    "Resolution" to "分辨率",
    "Category" to "分类",
    "Asset Type" to "素材类型",
    "Asset Genre" to "素材题材",
    "Script Type" to "脚本类型",
)

/** 分辨率这类组合串没有固定译名，按前缀翻（网页版 tagLabel 的同款规则） */
internal fun tagZh(raw: String): String {
    TAG_ZH[raw]?.let { return it }
    return raw
        .replace(Regex("^Ultrawide "), "超宽 ")
        .replace(Regex("^Dual "), "双屏 ")
        .replace(Regex("^Triple "), "三屏 ")
        .replace(Regex("^Portrait "), "竖屏 ")
        .replace(Regex("Standard Definition$"), "标清")
}
