import React from 'react';
import { Redirect, Tabs } from 'expo-router';
import { CallerTabBar } from '../../components/CallerTabBar.tsx';
import { useAuth } from '../../context/AuthContext.tsx';
import { isCallerRole } from '../../services/auth.ts';

export default function TabsLayout() {
  const { status, user } = useAuth();

  if (
    status !== 'authenticated' ||
    !user ||
    !isCallerRole(user.role) ||
    !user.is_active
  ) {
    return <Redirect href="/login" />;
  }

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        lazy: true,
        freezeOnBlur: true,
        tabBarHideOnKeyboard: true,
        tabBarStyle: {
          position: 'absolute',
          backgroundColor: 'transparent',
          borderTopWidth: 0,
          elevation: 0,
        },
      }}
      tabBar={(props) => <CallerTabBar {...props} />}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: 'Home',
          tabBarAccessibilityLabel: 'Home tab',
        }}
      />
      <Tabs.Screen
        name="leads"
        options={{
          title: 'Leads',
          tabBarAccessibilityLabel: 'Assigned Leads tab',
        }}
      />
      <Tabs.Screen
        name="follow-ups"
        options={{
          title: 'Follow-Ups',
          tabBarAccessibilityLabel: 'Follow-Ups tab',
        }}
      />
      <Tabs.Screen
        name="history"
        options={{
          title: 'Calls',
          tabBarAccessibilityLabel: 'Call History tab',
        }}
      />
      <Tabs.Screen
        name="account"
        options={{
          title: 'Account',
          tabBarAccessibilityLabel: 'Employee Account tab',
        }}
      />
    </Tabs>
  );
}
