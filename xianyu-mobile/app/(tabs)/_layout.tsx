import { Tabs } from 'expo-router';
// StackActions 未在 expo-router 顶层导出，从其内置 react-navigation routers 取用
import { StackActions } from 'expo-router/build/react-navigation/routers';
import { GlassTabBar } from '@/components/layout/GlassTabBar';

export default function TabsLayout() {
  return (
    <Tabs
      // iOS 26 风格悬浮玻璃 Tab 栏
      tabBar={(props) => <GlassTabBar {...props} />}
      screenOptions={{
        // Tab 层不再显示头部：内层原生 Stack 头部会自己处理状态栏，
        // 若两层头部同时显示，二级页顶部会出现一条状态栏高度的死区
        headerShown: false,
        // 不给场景额外垫底：内容延伸到屏幕底部、从玻璃栏后面滑过，
        // 否则底部会露出一条直角的底色带。避让由各页列表的 paddingBottom 负责
        // 清掉默认 Tab 栏的通栏底色/描边，避免在悬浮胶囊外出现直角色块
        tabBarStyle: {
          backgroundColor: 'transparent',
          borderTopWidth: 0,
          elevation: 0,
        },
      }}
    >
      <Tabs.Screen
        name="messages"
        options={{ title: '消息' }}
        // 切到"消息"tab 时把内层 messages Stack 弹回根(会话列表)，避免停在某个聊天详情
        listeners={({ navigation }: { navigation: { getState: () => { routes: { name: string; state?: { key?: string } }[] }; dispatch: (a: unknown) => void } }) => ({
          tabPress: () => {
            const route = navigation.getState().routes.find((r) => r.name === 'messages');
            const nestedKey = route?.state?.key;
            if (nestedKey) {
              navigation.dispatch({ ...StackActions.popToTop(), target: nestedKey });
            }
          },
        })}
      />
      <Tabs.Screen name="products" options={{ title: '团购券码' }} />
      <Tabs.Screen name="materials" options={{ title: '素材库' }} />      <Tabs.Screen
        name="mine"
        options={{ title: '我的' }}
        listeners={({ navigation }) => ({
          tabPress: () => {
            // 切到"我的"tab 时把内层 mine Stack 弹回根(菜单)，避免停在子页显示其他页面
            const mineRoute = navigation
              .getState()
              .routes.find((r: { name: string; state?: { key?: string } }) => r.name === 'mine');
            const nestedKey = mineRoute?.state?.key;
            if (nestedKey) {
              navigation.dispatch({ ...StackActions.popToTop(), target: nestedKey });
            }
          },
        })}
      />
    </Tabs>
  );
}
