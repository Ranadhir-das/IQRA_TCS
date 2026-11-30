import React from 'react';
import { Redirect, Tabs } from 'expo-router';
import { CallerTabBar } from '../../components/CallerTabBar.tsx';
import { useAuth } from '../../context/AuthContext.tsx';

export default function TabsLayout() {
  const { status, user } = useAuth();

  if (
    status !== 'authenticated' ||
    !user ||
    user.role !== 'EMPLOYEE' ||
    !user.is_active
  ) {
    return <Redirect href="/login" />;
  }

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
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
