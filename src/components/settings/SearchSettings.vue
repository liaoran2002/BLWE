<template>
  <div :data-section="'search'" class="st-group">
    <div class="st-group-title">搜索</div>

    <!-- ① 时长容差 -->
    <div class="st-row">
      <div class="st-name">时长容差</div>
      <div class="st-actions">
        <el-input-number
          :model-value="setting['player.durationToleranceSec']"
          size="small"
          style="width: 120px"
          :min="DURATION_TOLERANCE_MIN"
          :max="DURATION_TOLERANCE_MAX"
          :step="10"
          @update:model-value="(v: number | undefined) => setNumber('player.durationToleranceSec', v)"
        />
        <span class="st-desc">秒（MV / Live 自动放宽）</span>
      </div>
    </div>

    <!-- ② 降级阈值 -->
    <div class="st-row">
      <div class="st-name">降级重搜阈值</div>
      <div class="st-actions">
        <el-input-number
          :model-value="setting['player.minSearchResults']"
          size="small"
          style="width: 120px"
          :min="0"
          :max="MIN_SEARCH_RESULTS_MAX"
          :step="5"
          @update:model-value="(v: number | undefined) => setNumber('player.minSearchResults', v)"
        />
        <span class="st-desc">条；0 = 从不降级</span>
      </div>
    </div>

    <!--
      ③ 关键词加权（**在过滤关键词之上**，按用户要求）
      ================================================
      每一档两行：
        · 第一行 `[+] [分值] [−]`   —— 加号在左、减号在右
        · 第二行 关键词标签 + 「删除」（删除靠最右）
      这样分值调节和标签各自有空间，不会挤成一团。
    -->
    <div class="st-sub st-sub--split">
      <span class="st-sub-title">关键词加权</span>
      <el-button class="st-add-tier" size="small" text @click="openTierInput">
        添加分值档
      </el-button>
    </div>
    <!-- 新增分值档：点了「+ 分值档」才出现 -->
    <div v-if="tierInputVisible" class="st-row">
      <div class="st-name">新分值</div>
      <div class="st-actions">
        <el-input
          v-model="newTierText"
          size="small"
          style="width: 90px"
          placeholder="如 -5"
          autofocus
          @keyup.enter="addTier"
        />
        <!-- 确定：绿色（success）、取消：蓝色（primary）—— 和删除确认那组配色一致 -->
        <el-button size="small" type="success" @click="addTier">确定</el-button>
        <el-button size="small" type="primary" @click="cancelTierInput">取消</el-button>
      </div>
    </div>
    <div v-for="score in tagBonusScores" :key="`tb-${score}`" class="st-tier">
      <!--
        第一行：`[+] [分值] [−]` …… 「- 删除分值档」

        加号在最左、减号在中、删除按钮**推最右**（`margin-left: auto`）。
        中间是**数字输入框**，可以直接打字改成任意分值（比如 -50）；
        输入框失焦/回车时 `applyTagBonusScore` 会把键名换掉
        （`player.tagBonus` 的**键就是分值**）。
      -->
      <div class="st-tier-head">
        <el-button
          class="st-score-btn"
          size="small"
          text
          title="增加 1 分"
          @click="shiftTagBonusScore(score, 1)"
        >
          +
        </el-button>
        <el-input-number
          class="st-score-input"
          :model-value="Number(score)"
          :controls="false"
          :step="1"
          :min="TAG_BONUS_SCORE_HARD_MIN"
          :max="TAG_BONUS_SCORE_HARD_MAX"
          size="small"
          :class="Number(score) >= 0 ? 'st-score-pos' : 'st-score-neg'"
          @change="(v: number | undefined) => applyTagBonusScore(score, v)"
        />
        <el-button
          class="st-score-btn"
          size="small"
          text
          title="减小 1 分"
          @click="shiftTagBonusScore(score, -1)"
        >
          −
        </el-button>
        <!--
          删除分值档要**二次确认**

          点「删除分值档」后原地换成「确认删除？」+「确认 / 取消」按钮 ——
          这一档可能配了很多关键词，误点一次就全没了。
          确认前记在 `deletingScore` 里，所以同时只会有一档处于待确认状态。
        -->
        <template v-if="deletingScore === score">
          <span class="st-tier-del-ask">确认删除？</span>
          <!--
            确认 / 取消 用**实心按钮**（不带 `text`）

            踩过：原来加了 `text`（文字型按钮），`type="danger"` 只让**文字**变红，
            而面板底色是半透明玻璃、背后是视频画面 —— 红字常常糊在画面里看不清。
            实心按钮是"红底白字 / 蓝底白字"，对比度足够，不依赖背景。
          -->
          <el-button
            class="st-tier-del-confirm"
            size="small"
            type="danger"
            @click="confirmRemoveTagBonus(score)"
          >
            确认
          </el-button>
          <el-button
            class="st-tier-del-cancel"
            size="small"
            type="primary"
            @click="cancelRemoveTagBonus"
          >
            取消
          </el-button>
        </template>
        <el-button
          v-else
          class="st-tier-del"
          size="small"
          text
          @click="askRemoveTagBonus(score)"
        >
          删除分值档
        </el-button>
      </div>
      <!-- 第二行：关键词标签（标签多了自动换行） -->
      <div class="st-tier-tags">
        <el-tag
          v-for="(kw, i) in setting['player.tagBonus'][score] ?? []"
          :key="`tbk-${score}-${i}-${kw}`"
          closable
          size="small"
          :type="Number(score) >= 0 ? 'success' : 'danger'"
          @close="removeTagBonusKeyword(score, i)"
        >
          {{ kw }}
        </el-tag>
        <!-- 点 + 才出现输入框（同一个时间只有一个） -->
        <el-input
          v-if="tagInputs[score]?.visible"
          :model-value="tagInputs[score]?.text ?? ''"
          size="small"
          class="st-tag-input"
          placeholder="回车添加"
          autofocus
          @update:model-value="(v: string) => setTagInputText(score, v)"
          @keyup.enter="addTagBonusKeyword(score)"
          @blur="closeTagInput(score)"
        />
        <el-button v-else class="st-add" size="small" @click="openTagInput(score)">+</el-button>
      </div>
    </div>

    <!--
      ④ 过滤关键词（在加权**下面**）
      命中直接丢弃，所以和加权是两套 —— 界面上也分成两块。
    -->
    <div class="st-sub">
      过滤关键词
      <span class="st-desc">命中直接丢弃</span>
    </div>
    <div class="st-row st-row--tags">
      <div class="st-name">关键词</div>
      <div class="st-tags">
        <el-tag
          v-for="(kw, i) in setting['player.filterKeywords']"
          :key="`fk-${i}-${kw}`"
          closable
          size="small"
          @close="removeFilterKeyword(i)"
        >
          {{ kw }}
        </el-tag>
        <el-input
          v-if="filterInputVisible"
          v-model="newFilterKeyword"
          size="small"
          class="st-tag-input"
          placeholder="回车添加"
          autofocus
          @keyup.enter="addFilterKeyword"
          @blur="filterInputVisible = false"
        />
        <el-button v-else class="st-add" size="small" @click="openFilterInput">+</el-button>
      </div>
    </div>
  </div>
</template>

<script lang="ts">
import { defineComponent } from 'vue';
import { ElMessage } from 'element-plus';
import {
  /** 搜索排序：时长容差与降级阈值的取值范围 */
  DURATION_TOLERANCE_MAX,
  DURATION_TOLERANCE_MIN,
  /** 关键词加权分值的输入框安全范围（很宽，防手滑） */
  TAG_BONUS_SCORE_HARD_MAX,
  TAG_BONUS_SCORE_HARD_MIN,
  MIN_SEARCH_RESULTS_MAX,
} from '@common/constants';
import { useSettingFields } from './useSettingFields';


export default defineComponent({
  name: 'SearchSettings',
  setup: useSettingFields,
  data() {
    return {
      /** 关键词加权分值的输入框安全范围（很宽，防手滑） */
      TAG_BONUS_SCORE_HARD_MIN,
      TAG_BONUS_SCORE_HARD_MAX,
      /** 搜索排序：时长容差的范围 */
      DURATION_TOLERANCE_MIN,
      DURATION_TOLERANCE_MAX,
      MIN_SEARCH_RESULTS_MAX,
      /** 过滤关键词：输入框是否展开（点 + 才出现） */
      filterInputVisible: false,
      /** 过滤关键词输入框里正在打的字（回车才落到设置里） */
      newFilterKeyword: '',
      /**
       * 关键词加权：**每一档各自的输入框状态**
       *
       * 键是分值（字符串，与 `player.tagBonus` 的键一致），值是 `{ visible, text }`。
       * 用对象而不是「当前编辑哪一档」的单个变量：那样切档时上一档的半成品
       * 内容会丢，而用户很可能一边看一边改。
       */
      tagInputs: {} as Record<string, { visible: boolean; text: string }>,
      /** 新增分值档：输入框是否展开 */
      tierInputVisible: false,
      /** 新增分值档：输入的分值文本 */
      newTierText: '',
      /**
       * 正在等确认删除的分值档（`null` = 没有待确认的）
       *
       * 存的是分值字符串（`"5"` / `"-2"`），同一时间只会有一档处于待确认状态 ——
       * 点了别的档的「删除分值档」会把待确认的换成那一档。
       */
      deletingScore: null as string | null,
    };
  },
  computed: {
    /**
     * 关键词加权表的分值档（**按数值降序**）
     *
     * 排序是为了让界面上的标签有个稳定顺序 —— 直接用 `Object.keys` 的话，
     * 顺序取决于对象的插入顺序，用户改一次分值档位顺序就会跳。
     */
    tagBonusScores(): string[] {
      return Object.keys(this.setting['player.tagBonus'] ?? {}).sort(
        (a, b) => Number(b) - Number(a),
      );
    },
  },
  methods: {
    /**
     * 数值类设置（搜索排序用的两个）
     *
     * 落盘前夹紧到合法范围：`el-input-number` 自己会夹，但用户手输时
     * （清空、只留一位、粘贴一个大数）回调可能给 `undefined` 或越界值。
     */
    setNumber(
      key: 'player.durationToleranceSec' | 'player.minSearchResults',
      v: number | undefined,
    ): void {
      const n = Math.round(Number(v) || 0);
      /** 降级阈值允许 0（= 从不降级），容差不允许 —— 0 容差等于把 MV 全砍掉 */
      const min = key === 'player.minSearchResults' ? 0 : DURATION_TOLERANCE_MIN;
      const max = key === 'player.minSearchResults' ? MIN_SEARCH_RESULTS_MAX : DURATION_TOLERANCE_MAX;
      this.set(key, Math.min(max, Math.max(min, n)));
    },
    /**
     * 展开过滤关键词的输入框（点 `+` 才出现）
     *
     * 为什么不像原来那样**常显**输入框：一屏里有两处关键词（加权 + 过滤），
     * 每处都挂一个空输入框会让界面看起来很吵，而且用户多数时候是「来删词」不是「来加词」。
     * 点 `+` 展开、回车提交、失焦收起 —— 和 `el-tag` 的交互是同一套。
     */
    openFilterInput(): void {
      this.newFilterKeyword = '';
      this.filterInputVisible = true;
    },
    /**
     * 加一个过滤关键词
     *
     * 去重是必要的：重复词不会出错（`includes` 判断），但界面上会显示两个一样的标签，
     * 用户会以为没加进去又点一次。
     */
    addFilterKeyword(): void {
      const kw = this.newFilterKeyword.trim();
      if (!kw) {
        this.filterInputVisible = false;
        return;
      }
      const list = [...(this.setting['player.filterKeywords'] ?? [])];
      /**
       * 去重按**归一化后**比较（小写、去空格）—— 用户输入「吉他谱」和「吉他谱 」
       * 应该算同一个词，而 `includes` 判断本来就是归一化的，存两份没意义。
       */
      const norm = (s: string) => s.toLowerCase().replace(/\s+/g, '');
      if (!list.some((x) => norm(x) === norm(kw))) {
        list.push(kw);
        this.set('player.filterKeywords', list);
      }
      this.newFilterKeyword = '';
      this.filterInputVisible = false;
    },
    removeFilterKeyword(index: number): void {
      const list = [...(this.setting['player.filterKeywords'] ?? [])];
      list.splice(index, 1);
      this.set('player.filterKeywords', list);
    },

    // #region 关键词加权（每一档各自一个标签列表 + 各自的输入框）

    /*
     * 注意这里**没有** `tierKeywords(score)`（已删的死方法）。
     *
     * 它原来「读某一档的关键词数组、拿不到给空数组」，但**从未被调用** ——
     * 模板里直接读的是 `tagBonusScores`（带分值的有序数组），
     * 每个档位的词由 `setting['player.tagBonus']?.[score]` 就地取用，
     * 不需要再经一层包装。
     */

    /** 展开某一档的输入框 */
    openTagInput(score: string): void {
      this.tagInputs = { ...this.tagInputs, [score]: { visible: true, text: '' } };
    },
    setTagInputText(score: string, text: string): void {
      this.tagInputs = { ...this.tagInputs, [score]: { visible: true, text } };
    },
    closeTagInput(score: string): void {
      const cur = this.tagInputs[score];
      if (!cur) return;
      this.tagInputs = { ...this.tagInputs, [score]: { visible: false, text: '' } };
    },
    /**
     * 给某一档加一个关键词
     *
     * ## ⚠️ 整个对象必须换新引用再落盘
     *
     * `updateSetting` 对嵌套对象是**整体替换**语义（见 `main/utils/setting.ts`）：
     * 原地改 `this.setting['player.tagBonus'][score]` 不会触发写入 ——
     * 引用没变，主进程那边的深比较也看不出差异，表现就是「改了没反应」。
     */
    addTagBonusKeyword(score: string): void {
      const text = (this.tagInputs[score]?.text ?? '').trim();
      const next = { ...(this.setting['player.tagBonus'] ?? {}) };
      const list = [...(next[score] ?? [])];
      const norm = (s: string) => s.toLowerCase().replace(/\s+/g, '');
      if (text && !list.some((x) => norm(x) === norm(text))) {
        list.push(text);
        next[score] = list;
        this.set('player.tagBonus', next);
      }
      this.closeTagInput(score);
    },
    removeTagBonusKeyword(score: string, index: number): void {
      const next = { ...(this.setting['player.tagBonus'] ?? {}) };
      const list = [...(next[score] ?? [])];
      list.splice(index, 1);
      next[score] = list;
      this.set('player.tagBonus', next);
    },
    /** 展开「新增分值档」输入框 */
    openTierInput(): void {
      this.newTierText = '';
      this.tierInputVisible = true;
    },
    cancelTierInput(): void {
      this.tierInputVisible = false;
      this.newTierText = '';
    },
    /**
     * 新增一个分值档（如 `-8`）
     *
     * 校验：必须是整数、不能是已存在的档。
     *
     * ⚠️ **没有分值范围限制**（这里去掉过）—— 关键词加权现在不再被 clamp，
     * 用户想给「伴奏」配 `-50` 是完全合理的（比 `-4` 档更重地压下去）。
     * 早先限制 ±10 是因为打分侧会把加权夹在 ±10 内，超出无意义；
     * 那个 clamp 已经取消了，所以这里的限制也一起去掉。
     */
    addTier(): void {
      const raw = this.newTierText.trim();
      const n = Number(raw);
      if (!raw || !Number.isFinite(n) || !Number.isInteger(n)) {
        ElMessage.warning('请输入一个整数分值，例如 -5');
        return;
      }
      const key = String(n);
      const next = { ...(this.setting['player.tagBonus'] ?? {}) };
      if (key in next) {
        ElMessage.warning(`分值 ${key} 已经存在了`);
        return;
      }
      next[key] = [];
      this.set('player.tagBonus', next);
      this.cancelTierInput();
    },
    /**
     * 把一整档分值**加 1 / 减 1**（←/→ 按钮或键盘左右箭头）
     *
     * ## 为什么要改键名而不是改数值
     *
     * `player.tagBonus` 的**键就是分值**（`{ "5": [...], "-2": [...] }`），
     * 所以「把 +5 档改成 +6」= 把键 `"5"` 换成 `"6"`，**关键词跟着搬过去**。
     *
     * ## 撞到已存在的档就不动
     *
     * 已经有 `+6` 档时再按 →，两档会**合并**（关键词全并进 +6）——
     * 那是**丢信息**的（用户本来分了两档不同权重）。这里直接拒绝并提示，
     * 让他先删掉或改名，比悄悄合并不知不觉改变打分结果安全。
     *
     * @param score 当前分值（字符串键）
     * @param delta `+1` 或 `-1`
     */
    /**
     * 直接设成某个分值（数字输入框用）
     *
     * 和 `shiftTagBonusScore` 是**同一条换键逻辑**：`player.tagBonus` 的**键就是分值**，
     * 所以「把 +5 改成 +6」= 把键 `"5"` 换成 `"6"`，关键词跟着搬过去。
     *
     * 与增量版的区别只是「目标值怎么来」：这里来自输入框，可能是任意整数。
     *
     * @param score 当前分值（字符串键）
     * @param value 输入框给的新值（`undefined` = 清空了，直接忽略，等它失焦时再夹）
     */
    applyTagBonusScore(score: string, value: number | undefined): void {
      if (value == null) return;
      const from = Number(score);
      const to = Math.round(Number(value));
      if (!Number.isFinite(from) || !Number.isFinite(to)) return;
      const toKey = String(to);
      /** 没变就什么都不做（否则每次失焦都会重建一次对象） */
      if (toKey === score) return;
      const next = { ...(this.setting['player.tagBonus'] ?? {}) };
      if (toKey in next) {
        ElMessage.warning(`已经有 ${to > 0 ? '+' : ''}${to} 这一档了`);
        return;
      }
      /** 保持键顺序：新键放在**原位置**，否则这一档会跳到最后一行 */
      const rebuilt: Record<string, string[]> = {};
      for (const key of this.tagBonusScores) {
        if (key === score) rebuilt[toKey] = next[score] ?? [];
        else rebuilt[key] = next[key] ?? [];
      }
      this.set('player.tagBonus', rebuilt);
      /** 输入框的临时状态也跟着搬（否则正在输的那半截字会丢） */
      if (this.tagInputs[score]) {
        const moved = { ...this.tagInputs };
        moved[toKey] = moved[score];
        delete moved[score];
        this.tagInputs = moved;
      }
    },
    /**
     * 分值调节：`−` 减 1 / `+` 加 1
     *
     * 撞到已存在的档就不动并提示 —— 悄悄合并会**丢信息**
     * （用户本来分了两档不同权重），让他先删掉或改名，
     * 比悄悄合并不知不觉改变打分结果安全。
     *
     * @param score 当前分值（字符串键）
     * @param delta `+1` 或 `-1`
     */
    shiftTagBonusScore(score: string, delta: number): void {
      const from = Number(score);
      if (!Number.isFinite(from)) return;
      const to = from + delta;
      const toKey = String(to);
      if (toKey === score) return;
      const next = { ...(this.setting['player.tagBonus'] ?? {}) };
      if (toKey in next) {
        ElMessage.warning(`已经有 ${to > 0 ? '+' : ''}${to} 这一档了`);
        return;
      }
      /**
       * 重建对象时要**保持键的顺序**（`tagBonusScores` 依赖键序）
       *
       * 直接把新键塞到最后会让这一档在界面上**跳到最后一行** ——
       * 用户按一下 → 就往下一行跳，很别扭。
       * 所以按当前显示顺序重建，把新键放在**原位置**。
       */
      const rebuilt: Record<string, string[]> = {};
      for (const key of this.tagBonusScores) {
        if (key === score) rebuilt[toKey] = next[score] ?? [];
        else rebuilt[key] = next[key] ?? [];
      }
      this.set('player.tagBonus', rebuilt);

      /** 输入框的临时状态也跟着搬（否则用户正在输的那半截字会丢） */
      if (this.tagInputs[score]) {
        const moved = { ...this.tagInputs };
        moved[toKey] = moved[score];
        delete moved[score];
        this.tagInputs = moved;
      }
    },
    /**
     * 点「删除分值档」→ 先进入待确认状态（不真删）
     *
     * 那一行会原地换成「确认 / 取消」。之所以要二次确认：
     * 一档可能配了很多关键词，误点一次就全没了，而且没有撤销。
     */
    askRemoveTagBonus(score: string): void {
      this.deletingScore = score;
    },
    /** 取消删除：只退出待确认状态 */
    cancelRemoveTagBonus(): void {
      this.deletingScore = null;
    },
    /** 确认删除：真删，并清掉待确认状态 */
    confirmRemoveTagBonus(score: string): void {
      this.removeTagBonus(score);
      this.deletingScore = null;
    },
    /** 删掉一整档分值（连同它的关键词） */
    removeTagBonus(score: string): void {
      const next = { ...(this.setting['player.tagBonus'] ?? {}) };
      delete next[score];
      this.set('player.tagBonus', next);
      /**
       * 顺手清掉这一档的输入框状态
       *
       * `tagInputs` 是按分值键的对象，删档后那个键就没人再读了 ——
       * 不清的话它会一直留着（虽然只有几十字节，但属于「删了还在」的那种脏状态，
       * 而且如果用户再加一个同分值的档，会看到上次残留的半成品文字）。
       */
      if (this.tagInputs[score]) {
        const cleaned = { ...this.tagInputs };
        delete cleaned[score];
        this.tagInputs = cleaned;
      }
    },
  },
});
</script>

<style scoped>
/*
 * 分组内的小标题（「关键词加权」「过滤关键词」）
 *
 * 比 `st-group-title` 低一级：它是**同一页里的子块**，不该和分类标题抢视觉层级。
 */
.st-sub {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 14px 0 2px;
  padding-left: 2px;
  font-size: calc(12px * var(--fs));
  font-weight: 600;
  opacity: 0.8;
}
/*
 * 小标题行：**标题靠左、按钮靠右**
 *
 * 「关键词加权」这一行原来是「标题 + 说明 + 按钮」挤在一起，
 * 按钮位置随文字长度漂移。改成两端对齐后按钮固定在右边。
 * （说明文字「歌手名命中 +100…」按用户要求去掉了。）
 *
 * 并且**下面加一条细线**，把「关键词加权」这块和上面的搜索项分开 ——
 * 这条线比普通设置项之间的线**更细**，视觉上属于"次级分隔"。
 */
.st-sub--split {
  justify-content: space-between;
  margin-bottom: 0;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--panel-divider-fine);
}
.st-sub-title {
  flex: none;
}
/*
 * 一档分值 = 两行
 *
 *   第一行：`[+] [分值] [−]` ……………… 「- 删除分值档」（推最右）
 *   第二行：关键词标签…（+ 添加）
 *
 * 拆成两行是因为原来「分值 + 标签 + 删除」全挤一行，
 * 标签一多就换行错位，删除按钮还会跟着标签跑。
 */
.st-tier {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 2px;
  /* 和「关键词加权」下面那条**同一套细线**（两级都用 fine，比 st-row 淡） */
  border-bottom: 1px solid var(--panel-divider-fine);
}
.st-tier:last-child {
  border-bottom: none;
}
/* 第一行：分值调节靠左，删除推到最右 */
.st-tier-head {
  display: flex;
  align-items: center;
  gap: 2px;
}
.st-tier-tags {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding-left: 2px;
}
/* 「- 删除分值档」推到最右，和分值调节拉开距离，避免误点 */
.st-tier-del {
  margin-left: auto;
  opacity: 0.65;
}
.st-tier-del:hover {
  opacity: 1;
}
/*
 * 待确认删除时的提示文字「确认删除？」
 *
 * 它承担 `margin-left: auto` —— 把「提示 + 确认 + 取消」整组推到最右，
 * 和平时「删除分值档」的位置一致（不然提示会把按钮挤到左边去）。
 */
/* 待确认删除时的提示文字「确认删除？」：只推右 + 字号，**不设颜色**（跟面板文字走） */
.st-tier-del-ask {
  margin-left: auto;
  font-size: calc(12px * var(--fs));
  opacity: 0.9;
}
/*
 * 「确认」/「取消」：**用实心按钮，颜色交给 Element Plus**
 *
 * 只给间距和紧凑内边距，**不覆盖 color / background / border-color** ——
 * `type="danger"` / `type="primary"` 自带红/蓝底 + 对应的前景色，
 * 手动写 `color: #fff` 反而会和主题（`html.dark`）打架。
 */
.st-tier-del-confirm {
  margin-left: 4px;
  padding: 0 8px !important;
}
.st-tier-del-cancel {
  margin-left: 6px;
  padding: 0 8px !important;
}
/*
 * 分值输入框
 *
 * 中间是**数字输入框**（可直接打字改成任意分值，比如 -50），
 * 两边 `+` / `−` 微调。正负用颜色区分（绿 = 加分、红 = 减分），
 * 和原来的 `.st-score-pos` / `.st-score-neg` 同一套色值。
 */
.st-score-input {
  width: 62px;
}
.st-score-input :deep(.el-input__inner) {
  text-align: center;
  font-variant-numeric: tabular-nums;
  font-size: calc(13px * var(--fs));
  font-weight: 600;
}
/* 正负色要作用到内层 input 上（scoped 下够不到子组件内部） */
.st-score-input.st-score-pos :deep(.el-input__inner) {
  color: #67c23a;
}
.st-score-input.st-score-neg :deep(.el-input__inner) {
  color: #f56c6c;
}
/*
 * ←/→ 加减分按钮
 *
 * 用 `text` 型按钮（无边框）＋ 紧凑内边距，让它像一个可点的箭头而不是"按钮"——
 * 这一列已经有「删除」，三个按钮都做成方块会很挤。
 */
.st-score-btn {
  padding: 0 2px !important;
  min-width: 16px !important;
  font-size: calc(13px * var(--fs));
  line-height: 1;
  opacity: 0.7;
}
.st-score-btn:hover {
  opacity: 1;
}
.st-score-pos {
  color: #67c23a;
  font-variant-numeric: tabular-nums;
}
.st-score-neg {
  color: #f56c6c;
  font-variant-numeric: tabular-nums;
}
/*
 * 标签容器：**自动换行**
 *
 * 这是修掉横向滚动条的关键 —— 标签多了就往下排，而不是一直往右顶。
 */
.st-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
}
/* 标签添加输入框：窄一点，免得占满整行 */
.st-tag-input {
  width: 100px;
}
/* 「+」按钮：做成小方块，和标签同一视觉重量 */
.st-add {
  width: 24px;
  padding: 0;
  font-size: calc(14px * var(--fs));
  line-height: 1;
}
</style>
