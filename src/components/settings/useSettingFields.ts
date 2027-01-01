import { computed } from 'vue';
import type { AppSetting } from '@common/types/app_setting';
import { useSettingStore } from '../../stores/setting';

/** 分区读取同一份设置。写入交给主进程，再由设置广播更新视图。 */
export function useSettingFields() {
  const store = useSettingStore();
  const setting = computed(() => store.setting);
  function set<K extends keyof AppSetting>(key: K, value: AppSetting[K]): void {
    void store.update({ [key]: value } as Partial<AppSetting>);
  }
  return { store, setting, set };
}
