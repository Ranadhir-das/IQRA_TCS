import React, { useEffect, useState } from 'react';
import {
  Image,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ImageSourcePropType,
} from 'react-native';
import type { BottomTabBarProps } from '@react-navigation/bottom-tabs';
import { useAppTheme } from '../context/AppThemeContext.tsx';
import { useAutoDialer } from '../context/AutoDialerContext.tsx';

const TAB_ICONS: Record<string, ImageSourcePropType> = {
  index: require('../../assets/images/tab-icons/index.png'),
  leads: require('../../assets/images/tab-icons/leads.png'),
  'follow-ups': require('../../assets/images/tab-icons/leave.png'),
  history: require('../../assets/images/tab-icons/history.png'),
  account: require('../../assets/images/tab-icons/account.png'),
  more: require('../../assets/images/tab-icons/more.png'),
};

const TabIcon = React.memo(function TabIcon({
  name,
  color,
  showLiveDot = false,
  dotBorderColor,
  dotColor,
}: {
  name: string;
  color: string;
  showLiveDot?: boolean;
  dotBorderColor: string;
  dotColor: string;
}) {
  return (
    <View style={styles.iconWrap}>
      <Image
        source={TAB_ICONS[name] ?? TAB_ICONS.more}
        resizeMode="contain"
        style={[styles.icon, { tintColor: color }]}
      />
      {showLiveDot ? (
        <View
          style={[
            styles.liveDot,
            {
              backgroundColor: dotColor,
              borderColor: dotBorderColor,
            },
          ]}
        />
      ) : null}
    </View>
  );
});

/**
 * Theme-integrated floating bottom navigation dock for IQRA TCS.
 * Uses concentric nested radii (28px outer dock -> 22px inner active pill),
 * uniform 5-column justification, and adapts seamlessly to Light and Dark themes.
 */
export const CallerTabBar = React.memo(function CallerTabBar({
  state,
  descriptors,
  navigation,
  insets,
}: BottomTabBarProps) {
  const { colors, mode } = useAppTheme();
  const { session: dialerSession } = useAutoDialer();
  const [keyboardVisible, setKeyboardVisible] = useState(Keyboard.isVisible());

  useEffect(() => {
    const show = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow',
      () => setKeyboardVisible(true)
    );
    const hide = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide',
      () => setKeyboardVisible(false)
    );
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  if (keyboardVisible) return null;

  const hasActiveDialer =
    Boolean(dialerSession) &&
    (dialerSession?.status === 'active' ||
      dialerSession?.status === 'paused' ||
      Boolean(dialerSession?.activeAttemptDraft));

  const dockBg = mode === 'dark' ? '#0F2136' : '#FFFFFF';
  const dockBorder = mode === 'dark' ? '#244266' : '#D0DDEC';
  const activePillBg = colors.primary;
  const activeFg = colors.onPrimary;
  const inactiveFg = mode === 'dark' ? '#94A3B8' : '#52657A';

  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.footer,
        {
          paddingBottom: Math.max(insets.bottom, 12),
          paddingLeft: Math.max(insets.left, 14),
          paddingRight: Math.max(insets.right, 14),
        },
      ]}
    >
      <View
        style={[
          styles.bar,
          {
            backgroundColor: dockBg,
            borderColor: dockBorder,
            shadowColor: colors.shadow,
          },
        ]}
      >
        {state.routes.map((route, index) => {
          const selected = state.index === index;
          const options = descriptors[route.key].options;
          const title = options.title ?? route.name;
          const itemTint = selected ? activeFg : inactiveFg;

          return (
            <Pressable
              key={route.key}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              accessibilityLabel={options.tabBarAccessibilityLabel ?? title}
              testID={options.tabBarButtonTestID}
              onPress={() => {
                const event = navigation.emit({
                  type: 'tabPress',
                  target: route.key,
                  canPreventDefault: true,
                });
                if (!selected && !event.defaultPrevented) {
                  navigation.navigate(route.name, route.params);
                }
              }}
              onLongPress={() =>
                navigation.emit({ type: 'tabLongPress', target: route.key })
              }
              style={({ pressed }) => [
                styles.tab,
                selected && [
                  styles.selected,
                  {
                    backgroundColor: activePillBg,
                    shadowColor: colors.primary,
                  },
                ],
                pressed && styles.pressed,
              ]}
            >
              <TabIcon
                name={route.name}
                color={itemTint}
                showLiveDot={route.name === 'index' && hasActiveDialer}
                dotColor={colors.success}
                dotBorderColor={selected ? activePillBg : dockBg}
              />
              <Text
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.84}
                allowFontScaling={false}
                maxFontSizeMultiplier={1.1}
                style={[
                  styles.label,
                  { color: itemTint },
                  selected && styles.selectedLabel,
                ]}
              >
                {title}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  footer: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: 'transparent',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 999,
    elevation: 8,
  },
  bar: {
    width: '100%',
    maxWidth: 500,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: 28,
    padding: 6,
    gap: 4,
    borderWidth: 1,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.12,
    shadowRadius: 10,
    elevation: 6,
  },
  tab: {
    flex: 1,
    height: 52,
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 22,
    gap: 3,
    paddingHorizontal: 4,
  },
  selected: {
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.25,
    shadowRadius: 6,
    elevation: 4,
  },
  iconWrap: {
    position: 'relative',
    width: 22,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  icon: {
    width: 19,
    height: 19,
  },
  liveDot: {
    position: 'absolute',
    top: -2,
    right: -4,
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  label: {
    fontSize: 10.5,
    fontWeight: '600',
    textAlign: 'center',
    letterSpacing: 0.1,
  },
  selectedLabel: {
    fontWeight: '800',
  },
  pressed: {
    opacity: 0.82,
  },
});
