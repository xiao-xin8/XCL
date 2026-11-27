/**
 * 字号与字重。
 *
 * 全项目只有这几档用途，别在 `sx` 里再写死 px：
 * - `label` 标签（信息行左侧、卡片副标题）
 * - `sub`   副文案（设置项下面那行灰字）
 * - `body`  正文（设置项标题、列表标题、按钮之外的常规文字）
 * - `group` 分组标题（卡片头那一行）
 * - `value` 值（信息行右侧，比标签大一档、重一档）
 * - `num`   数字（统计条的大数字）
 *
 * 为什么收在一起：以前 13.5 / 12.5 / 11.5 散在十几个文件里各写各的，
 * 改一次视觉要挨个找，而且下次一定对不上。新代码一律从这里取。
 */

export const TYPE = {
  label: { fontSize: 12, lineHeight: 1.6 },
  sub: { fontSize: 11.5, lineHeight: 1.65 },
  body: { fontSize: 13.5, lineHeight: 1.6 },
  group: { fontSize: 13.5, fontWeight: 600, lineHeight: 1.6 },
  value: { fontSize: 15, fontWeight: 500, lineHeight: 1.55 },
  num: { fontSize: 22, fontWeight: 500, lineHeight: 1.2 },
};
