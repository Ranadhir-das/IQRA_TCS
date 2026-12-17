import React, { useEffect } from 'react';
import {
  Stack,
  router,
  usePathname,
} from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { ActivityIndicator, AppState, InteractionManager, StyleSheet, Text, View } from 'react-native';
import { BrandLogo } from '../components/BrandLogo.tsx';
import { AppUpdateModal } from '../components/AppUpdateModal.tsx';
import { PeerAppreciationModal } from '../components/PeerAppreciationModal.tsx';
import { APP_NAME, APP_SUBTITLE } from '../constants/config.ts';
import { AppThemeProvider, useAppTheme } from '../context/AppThemeContext.tsx';
import { AuthProvider, useAuth } from '../context/AuthContext.tsx';
import { AutoDialerProvider } from '../context/AutoDialerContext.tsx';
import { isCallerRole } from '../services/auth.ts';
import { runOutgoingRecordingSyncPass } from '../services/recordingSyncEngine.ts';

void SplashScreen.preventAutoHideAsync().catch(() => {});

function AuthRouteGuard() {
  const { status, user } = useAuth();
  const pathname = usePathname();

  useEffect(() => {
    if (status === 'loading') {
      return;
    }

    const isEmployeeAuthenticated =
      status === 'authenticated' &&
      Boolean(user) &&
      isCallerRole(user?.role) &&
      user?.is_active === true;

    if (!isEmployeeAuthenticated) {
      if (pathname !== '/login') {
        router.replace('/login');
      }
      return;
    }

    if (pathname === '/login') {
      router.replace('/(tabs)');
    }
  }, [status, user, pathname]);

  return null;
}

function RecordingSyncLifecycleTrigger({ userId }: { userId: number }) {
  useEffect(() => {
    // Defer initial background recording scan until after first-paint interactions
    // so Home loads and responds instantly without bridge contention.
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const interactionTask = InteractionManager.runAfterInteractions(() => {
      timeoutId = setTimeout(() => {
        void runOutgoingRecordingSyncPass(userId).catch(() => {});
      }, 1500);
    });
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void runOutgoingRecordingSyncPass(userId).catch(() => {});
      }
    });
    return () => {
      interactionTask.cancel();
      if (timeoutId) clearTimeout(timeoutId);
      sub.remove();
    };
  }, [userId]);

  return null;
}

function RootNavigator() {
  const { colors, ready } = useAppTheme();
  const { status, user } = useAuth();

  useEffect(() => {
    if (ready && status !== 'loading') {
      void SplashScreen.hideAsync().catch(() => {});
    }
  }, [ready, status]);

  if (!ready || status === 'loading') {
    return (
      <View style={[styles.splashContainer, { backgroundColor: colors.background }]}>
        <BrandLogo
          size={96}
          accessibilityLabel="IQRA TCS official logo"
          style={styles.brandLogoSpacing}
        />
        <Text style={[styles.splashTitle, { color: colors.text }]}>{APP_NAME}</Text>
        <Text style={[styles.splashSubtitle, { color: colors.muted }]}>
          {APP_SUBTITLE}
        </Text>
        <ActivityIndicator
          size="large"
          color={colors.primary}
          style={styles.splashSpinner}
        />
      </View>
    );
  }

  const isEmployeeAuthenticated =
    status === 'authenticated' &&
    Boolean(user) &&
    isCallerRole(user?.role) &&
    user?.is_active === true;

  return (
    <>
      <AuthRouteGuard />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.background },
          animation: 'slide_from_right',
        }}
      >
        <Stack.Screen name="login" />
        <Stack.Protected guard={isEmployeeAuthenticated}>
          <Stack.Screen name="(tabs)" />
          <Stack.Screen name="add-lead" />
          <Stack.Screen name="lead-details" />
          <Stack.Screen name="log-call" />
          <Stack.Screen name="schedule-followup" />
          <Stack.Screen name="change-password" />
          <Stack.Screen name="auto-dialer" />
          <Stack.Screen name="peer-appreciation" />
          <Stack.Screen name="admissions" />
          <Stack.Screen name="recognition" />
          <Stack.Screen name="performance" />
          <Stack.Screen name="fee-structure" />
          <Stack.Screen name="recording-sync" />
        </Stack.Protected>
      </Stack>
      {isEmployeeAuthenticated && user?.id ? (
        <RecordingSyncLifecycleTrigger userId={user.id} />
      ) : null}
      {isEmployeeAuthenticated ? <PeerAppreciationModal /> : null}
      {isEmployeeAuthenticated ? <AppUpdateModal /> : null}
    </>
  );
}

function ThemedApp() {
  const { mode } = useAppTheme();

  return (
    <>
      <StatusBar style={mode === 'dark' ? 'light' : 'dark'} />
      <AuthProvider>
        <AutoDialerProvider>
          <RootNavigator />
        </AutoDialerProvider>
      </AuthProvider>
    </>
  );
}

export default function RootLayout() {
  return (
    <AppThemeProvider>
      <ThemedApp />
    </AppThemeProvider>
  );
}

const styles = StyleSheet.create({
  splashContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  brandLogoSpacing: {
    marginBottom: 16,
  },
  splashTitle: {
    fontSize: 24,
    fontWeight: '800',
    letterSpacing: 0.4,
  },
  splashSubtitle: {
    fontSize: 14,
    marginTop: 4,
  },
  splashSpinner: {
    marginTop: 24,
  },
});
