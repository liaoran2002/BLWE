<template>
  <div :data-section="'ui'" class="st-group">
    <div class="st-group-title">界面</div>
    <div class="st-row">
      <div class="st-name">主题色</div>
      <div class="st-color-box">
        <el-input
          class="st-hex"
          size="small"
          :model-value="setting['common.themeColor']"
          spellcheck="false"
          @change="(v: string) => setColor('common.themeColor', v)"
        />
        <el-color-picker
          :model-value="setting['common.themeColor']"
          size="small"
          @update:model-value="(v: string | null) => setColor('common.themeColor', v)"
        />
      </div>
    </div>
    <div class="st-row">
      <div class="st-name">字体颜色</div>
      <div class="st-color-box">
        <el-input
          class="st-hex"
          size="small"
          :model-value="setting['common.fontColor']"
          spellcheck="false"
          @change="(v: string) => setColor('common.fontColor', v)"
        />
        <el-color-picker
          :model-value="setting['common.fontColor']"
          size="small"
          @update:model-value="(v: string | null) => setColor('common.fontColor', v)"
        />
      </div>
    </div>
    <div class="st-row st-row--slider">
      <div class="st-name">透明度</div>
      <div class="st-slider-box">
        <el-slider
          class="st-slider"
          :model-value="setting['common.glassTransparency']"
          :min="GLASS_TRANSPARENCY_MIN"
          :max="GLASS_TRANSPARENCY_MAX"
          :step="GLASS_TRANSPARENCY_STEP"
          @update:model-value="(v: number | number[]) => setTransparency(v)"
        />
        <span class="st-value">{{ setting['common.glassTransparency'] }}%</span>
      </div>
    </div>
    <!--
      控制栏闲置透明度

      管的是「鼠标**不**悬停时整个控制栏淡到多透明」（移上去恢复完全不透明）。
      和上面的「透明度」不是一回事：那个管玻璃**底色**，悬停前后都一样。
    -->
    <div class="st-row st-row--slider">
      <div class="st-name">
        控制栏闲置透明度
      </div>
      <div class="st-slider-box">
        <el-slider
          class="st-slider"
          :model-value="setting['common.idleOpacity']"
          :min="IDLE_OPACITY_MIN"
          :max="IDLE_OPACITY_MAX"
          :step="IDLE_OPACITY_STEP"
          @update:model-value="(v: number | number[]) => setIdleOpacity(v)"
        />
        <span class="st-value">{{ setting['common.idleOpacity'] }}%</span>
      </div>
    </div>
    <div class="st-row st-row--slider">
      <div class="st-name">模糊强度</div>
      <div class="st-slider-box">
        <el-slider
          class="st-slider"
          :model-value="blurPercent"
          :min="GLASS_TRANSPARENCY_MIN"
          :max="GLASS_TRANSPARENCY_MAX"
          :step="GLASS_BLUR_PERCENT_STEP"
          @update:model-value="(v: number | number[]) => setBlurPercent(v)"
        />
        <span class="st-value">{{ blurPercent }}%</span>
      </div>
    </div>
    <div class="st-row st-row--slider">
      <div class="st-name">阴影强度</div>
      <div class="st-slider-box">
        <el-slider
          class="st-slider"
          :model-value="shadowPercent"
          :min="GLASS_TRANSPARENCY_MIN"
          :max="GLASS_TRANSPARENCY_MAX"
          :step="GLASS_SHADOW_PERCENT_STEP"
          @update:model-value="(v: number | number[]) => setShadowPercent(v)"
        />
        <span class="st-value">{{ shadowPercent }}%</span>
      </div>
    </div>
    <!--
      界面字号

      只影响**弹窗里的界面**（管理 / 列表 / 设置 / 关于）的字号 ——
      标题栏、控制栏、托盘菜单都不跟着变（托盘菜单是独立页面，
      主进程用 `tray-menu.html` 自己渲染）。

      存的是百分比，落地成 CSS 变量 `--fs = 1 + 值/100`（见 `utils/uiTheme.ts`），
      每处字号写成 `calc(13px * var(--fs))` —— 放大的只是字，间距和布局不动。
    -->
    <div class="st-row st-row--slider">
      <div class="st-name">界面字号</div>
      <div class="st-slider-box">
        <el-slider
          class="st-slider"
          :model-value="setting['ui.fontScale']"
          :min="FONT_SCALE_MIN"
          :max="FONT_SCALE_MAX"
          :step="FONT_SCALE_STEP"
          @update:model-value="(v: number | number[]) => setFontScale(v)"
        />
        <span class="st-value">{{ fontScaleLabel }}</span>
      </div>
    </div>
    <!--
      窗口宽高比

      `allow-create` 让用户能直接输入一个比例（如 21:9、9:16），输入的值会被
      加进列表并持久化（`common.customAspectRatios`），下次打开还在。
      `filterable` 让选项多了以后能搜。
    -->
    <div class="st-row">
      <div class="st-name">窗口宽高比</div>
      <el-select
        :model-value="setting['common.windowAspectRatio']"
        size="small"
        style="width: 170px"
        filterable
        allow-create
        default-first-option
        :reserve-keyword="false"
        @update:model-value="(v: string) => setAspectRatio(v)"
      >
        <el-option
          v-for="opt in aspectRatioOptions"
          :key="opt.value"
          :label="opt.label"
          :value="opt.value"
        />
      </el-select>
    </div>
  </div>
</template>

<script lang="ts">
import { defineComponent } from 'vue';
import { ElMessage } from 'element-plus';
import {
  ASPECT_RATIO_FREE,
  ASPECT_RATIO_MAX_LENGTH,
  ASPECT_RATIO_OPTIONS,
  ASPECT_RATIO_PATTERN,
  CUSTOM_ASPECT_RATIO_MAX_COUNT,
  /** 界面字号：-50 ~ 50（百分比），十步一进 */
  FONT_SCALE_MAX,
  FONT_SCALE_MIN,
  FONT_SCALE_STEP,
  GLASS_BLUR_PERCENT_PER_PX,
  GLASS_BLUR_PERCENT_STEP,
  GLASS_SHADOW_PERCENT_PER_PX,
  GLASS_SHADOW_PERCENT_STEP,
  GLASS_TRANSPARENCY_MAX,
  GLASS_TRANSPARENCY_MIN,
  GLASS_TRANSPARENCY_STEP,
  /** 控制栏闲置透明度的范围与步进（0-100，**五步一进**） */
  IDLE_OPACITY_MAX,
  IDLE_OPACITY_MIN,
  IDLE_OPACITY_STEP,
} from '@common/constants';
import { useSettingFields } from './useSettingFields';
import { parseHexColor } from '../../utils/uiTheme';

/**
 * 把滑块回调的值收敛成「范围内的步进倍数」
 *
 * 滑块本身已经按 step 取整了，这里再兜一次：回调可能给数组、浮点，
 * 旧实例 / 键盘操作也可能塞进 53 这种值，落盘前统一归到步进的倍数。
 */
const snapSlider = (v: number | number[], min: number, max: number, step: number): number => {
  const n = Array.isArray(v) ? v[0] : v;
  const raw = Math.min(max, Math.max(min, Math.round(Number(n) || 0)));
  return Math.round(raw / step) * step;
};

export default defineComponent({
  name: 'AppearanceSettings',
  setup: useSettingFields,
  data() {
    return {
      /** 透明度的取值范围与步进 */
      GLASS_TRANSPARENCY_MIN,
      GLASS_TRANSPARENCY_MAX,
      GLASS_TRANSPARENCY_STEP,
      /** 界面字号：-50 ~ 50（百分比），十步一进 */
      FONT_SCALE_MIN,
      FONT_SCALE_MAX,
      FONT_SCALE_STEP,
      /** 控制栏闲置透明度：0-100，**五步一进** */
      IDLE_OPACITY_MIN,
      IDLE_OPACITY_MAX,
      IDLE_OPACITY_STEP,
      /** 模糊强度 / 阴影强度：滑块是百分比（0-100%，5% 一档），存的却是 0-20px */
      GLASS_BLUR_PERCENT_STEP,
      GLASS_SHADOW_PERCENT_STEP,
    };
  },
  computed: {
    /** 「界面字号」的显示文案：0 显示 `0%`，正数带 `+` */
    fontScaleLabel(): string {
      const v = this.setting['ui.fontScale'] ?? 0;
      return v > 0 ? `+${v}%` : `${v}%`;
    },
    /** 模糊强度界面上显示的百分比（0-20px -> 0-100%） */
    blurPercent(): number {
      return this.setting['common.glassBlur'] * GLASS_BLUR_PERCENT_PER_PX;
    },
    /** 阴影强度界面上显示的百分比（0-20px -> 0-100%） */
    shadowPercent(): number {
      return this.setting['common.glassShadow'] * GLASS_SHADOW_PERCENT_PER_PX;
    },
    /**
     * 下拉框的选项 = 固定预设 + 用户自己输入过的比例
     *
     * 预设里已经有 `16:9` / `4:3` / `free`，自定义列表要去掉重复的
     * （用户可能把 16:9 又输了一遍），否则下拉框里会出现两个「16:9」。
     */
    aspectRatioOptions(): { label: string; value: string }[] {
      const presetValues = new Set<string>(ASPECT_RATIO_OPTIONS.map((o) => o.value));
      const custom = this.setting['common.customAspectRatios']
        .filter((v) => v && !presetValues.has(v))
        .map((v) => ({ label: v, value: v }));
      return [...ASPECT_RATIO_OPTIONS.map((o) => ({ label: o.label, value: o.value })), ...custom];
    },
  },
  methods: {
    /**
     * 颜色（主题色 / 字体颜色）
     *
     * 两个入口共用：前面那个 16 进制输入框（手输 #RRGGBB）和后面的取色盘。
     * 取色盘取消选择时会回 null，这时候直接忽略；输入框里写的东西一律先校验，
     * 不合法就不落盘（不然会把上一次的好颜色覆盖成垃圾值）。
     */
    setColor(key: 'common.themeColor' | 'common.fontColor', v: string | null | undefined): void {
      if (v == null) return;
      const value = v.trim().toLowerCase();
      if (!parseHexColor(value)) return;
      this.set(key, value);
    },
    /**
     * 透明度：就是玻璃底色 `rgba(255,255,255,x)` 里的 x（百分比）
     *
     * 滑块本身已经按 step 取整了，这里再吸附一次：旧实例 / 键盘 / 未来换控件
     * 都可能塞进 53 这种值，落盘前统一归到 5 的倍数。
     */
    setFontScale(v: number | number[]): void {
      this.set('ui.fontScale', snapSlider(v, FONT_SCALE_MIN, FONT_SCALE_MAX, FONT_SCALE_STEP));
    },
    setTransparency(v: number | number[]): void {
      this.set(
        'common.glassTransparency',
        snapSlider(v, GLASS_TRANSPARENCY_MIN, GLASS_TRANSPARENCY_MAX, GLASS_TRANSPARENCY_STEP),
      );
    },
    /**
     * 控制栏闲置透明度
     *
     * 与其它滑块一样过 `snapSlider`：`el-slider` 在某些交互下会给出
     * 不在步进上的值（拖动 + 键盘微调），统一夹一次能保证存进去的总是整步。
     * 这里步进是 **5**（0-100 五步一进），所以存进去的会是 0/5/10/…/100。
     */
    setIdleOpacity(v: number | number[]): void {
      this.set(
        'common.idleOpacity',
        snapSlider(v, IDLE_OPACITY_MIN, IDLE_OPACITY_MAX, IDLE_OPACITY_STEP),
      );
    },
    /**
     * 模糊强度：界面按百分比走（5% 一档），存的是 0-20 的 px
     *
     * 100% = 20px，所以 px = 百分比 / 5。
     */
    setBlurPercent(v: number | number[]): void {
      const pct = snapSlider(v, 0, 100, GLASS_BLUR_PERCENT_STEP);
      this.set('common.glassBlur', Math.round(pct / GLASS_BLUR_PERCENT_PER_PX));
    },
    /** 阴影强度：和模糊强度一个套路（界面百分比、实际 0-20px） */
    setShadowPercent(v: number | number[]): void {
      const pct = snapSlider(v, 0, 100, GLASS_SHADOW_PERCENT_STEP);
      this.set('common.glassShadow', Math.round(pct / GLASS_SHADOW_PERCENT_PER_PX));
    },
    /**
     * 设置窗口宽高比
     *
     * 三种输入都要处理：
     *  1. 固定预设（`16:9` / `4:3` / `free`）→ 直接用；
     *  2. 已有自定义比例 → 直接用；
     *  3. **新输入的比例**（`allow-create` 放进来的任意字符串）→ 先校验格式，
     *     合法才落盘，并把它加进 `common.customAspectRatios` 让它留在下拉列表里。
     *
     * 校验必须做：输入框里可以敲任何东西（`abc`、`16/9`、空串），
     * 非法值落盘后主进程会当成 `0`（不限制），界面却显示着 `abc` —— 两边不一致。
     */
    setAspectRatio(v: string): void {
      const value = String(v ?? '').trim();

      // 「不限制」和空值：回到不限制
      if (!value || value === ASPECT_RATIO_FREE) {
        this.set('common.windowAspectRatio', ASPECT_RATIO_FREE);
        return;
      }

      if (!ASPECT_RATIO_PATTERN.test(value) || value.length > ASPECT_RATIO_MAX_LENGTH) {
        ElMessage.warning('宽高比格式应为「宽:高」，例如 16:9 或 21:9');
        return;
      }

      // 解析一次，挡掉 `0:9` / `16:0` 这种数学上无意义的值
      const [w, h] = value.split(':').map(Number);
      if (!(w > 0) || !(h > 0)) {
        ElMessage.warning('宽高比两边的数字都必须大于 0');
        return;
      }

      this.set('common.windowAspectRatio', value);

      // 新比例就记进下拉列表（已有则不重复加）
      const presetValues = ASPECT_RATIO_OPTIONS.map((o) => o.value) as string[];
      const list = this.setting['common.customAspectRatios'];
      if (!presetValues.includes(value) && !list.includes(value)) {
        // 只留最近若干个，避免长期使用后列表无限膨胀
        const next = [...list, value].slice(-CUSTOM_ASPECT_RATIO_MAX_COUNT);
        this.set('common.customAspectRatios', next);
      }
    },
  },
});
</script>

<style scoped>
/* 颜色行：前面是 16 进制输入框，后面是取色盘 */
.st-color-box {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
}
.st-hex {
  width: 104px;
}
.st-hex :deep(.el-input__inner) {
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.04em;
  text-align: center;
}
/* 滑块 + 右侧常显数值：值必须一直看得见，别只靠悬停 tooltip */
.st-slider-box {
  display: flex;
  align-items: center;
  gap: 10px;
  /* 右边这一列吃掉剩余宽度：弹窗加宽后滑块跟着变长，而不是留一片空白 */
  flex: 1;
  min-width: 0;
  justify-content: flex-end;
}
.st-slider {
  /* 不再是固定 180px：跟着弹窗宽度走，窄也不会小于 180 */
  flex: 1 1 auto;
  width: auto;
  min-width: 180px;
  max-width: 420px;
}
.st-value {
  /* 固定 42px 在 +50% 字号下会把 `+50%` 撑出格子 */
  min-width: 52px;
  white-space: nowrap;
  text-align: right;
  font-size: calc(12px * var(--fs));
  /* 数字等宽，拖动时不会左右跳 */
  font-variant-numeric: tabular-nums;
  opacity: 0.75;
}
</style>
