/**
 * 聊天买家备注编辑弹窗
 *
 * 备注仅保存在本机（lib/chatRemarks），保存后聊天头部与会话列表优先展示备注名。
 */
import { useEffect, useState } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useColorScheme } from 'react-native';
import { Button, FormModal, Input } from '@/components/ui';
import { colors, spacing, typography } from '@/lib/theme';

interface RemarkModalProps {
  visible: boolean;
  /** 当前备注（打开时回填） */
  value: string;
  saving?: boolean;
  onClose: () => void;
  /** 保存备注；传空字符串表示清除备注 */
  onSave: (remark: string) => void;
}

export function RemarkModal({ visible, value, saving, onClose, onSave }: RemarkModalProps) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const [text, setText] = useState(value);

  useEffect(() => {
    if (visible) setText(value);
  }, [visible, value]);

  return (
    <FormModal
      visible={visible}
      onClose={() => {
        if (!saving) onClose();
      }}
      title="设置备注"
      contentStyle={styles.sheet}
    >
      <Text style={[styles.hint, { color: c.textSecondary }]}>
        备注仅保存在本机，用于在聊天和会话列表中显示；留空保存可清除备注。
      </Text>
      <Input
        value={text}
        onChangeText={setText}
        placeholder="例如：老客户 / 收货地址备注"
        maxLength={30}
        editable={!saving}
        autoFocus
        style={styles.input}
      />
      <View style={styles.actions}>
        <Button
          label="取消"
          variant="secondary"
          onPress={onClose}
          disabled={saving}
          style={styles.actionBtn}
        />
        <Button
          label="保存"
          onPress={() => onSave(text.trim())}
          loading={saving}
          disabled={saving}
          style={styles.actionBtn}
        />
      </View>
    </FormModal>
  );
}

const styles = StyleSheet.create({
  sheet: { padding: spacing.lg },
  hint: { ...typography.small, lineHeight: 18, marginBottom: spacing.md },
  input: { marginTop: 0 },
  actions: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.lg },
  actionBtn: { flex: 1 },
});
