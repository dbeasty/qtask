import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import React from 'react';
import { ActivityIndicator, View } from 'react-native';
import { useAuth } from '../auth/AuthContext';
import { useUnreadCount } from '../hooks/useUnreadCount';
import { HouseholdScreen } from '../screens/HouseholdScreen';
import { LoginScreen } from '../screens/LoginScreen';
import { NotificationsScreen } from '../screens/NotificationsScreen';
import { ProjectDetailScreen } from '../screens/ProjectDetailScreen';
import { ProjectsScreen } from '../screens/ProjectsScreen';
import { SearchScreen } from '../screens/SearchScreen';
import { ServerSetupScreen } from '../screens/ServerSetupScreen';
import { ShoppingModeScreen } from '../screens/ShoppingModeScreen';
import { SyncScreen } from '../screens/SyncScreen';
import { TaskDetailScreen } from '../screens/TaskDetailScreen';
import { TaskListScreen } from '../screens/TaskListScreen';

const Stack = createNativeStackNavigator();
const Tab = createBottomTabNavigator();

function ProjectsStack() {
  return (
    <Stack.Navigator>
      <Stack.Screen name="ProjectsList" component={ProjectsScreen} options={{ title: 'Projects' }} />
      <Stack.Screen name="ProjectDetail" component={ProjectDetailScreen} options={{ title: 'Edit project' }} />
      <Stack.Screen name="TaskList" component={TaskListScreen} />
      <Stack.Screen name="TaskDetail" component={TaskDetailScreen} options={{ title: 'Task' }} />
      <Stack.Screen name="ShoppingMode" component={ShoppingModeScreen} options={{ title: 'Shopping' }} />
      <Stack.Screen name="Household" component={HouseholdScreen} options={{ title: 'Household' }} />
    </Stack.Navigator>
  );
}

function SearchStack() {
  return (
    <Stack.Navigator>
      <Stack.Screen name="SearchHome" component={SearchScreen} options={{ title: 'Search' }} />
      <Stack.Screen name="TaskList" component={TaskListScreen} />
      <Stack.Screen name="TaskDetail" component={TaskDetailScreen} options={{ title: 'Task' }} />
      <Stack.Screen name="ShoppingMode" component={ShoppingModeScreen} options={{ title: 'Shopping' }} />
    </Stack.Navigator>
  );
}

function NotificationsStack() {
  return (
    <Stack.Navigator>
      <Stack.Screen name="NotificationsHome" component={NotificationsScreen} options={{ title: 'Notifications' }} />
    </Stack.Navigator>
  );
}

function SyncStack() {
  return (
    <Stack.Navigator>
      <Stack.Screen name="SyncHome" component={SyncScreen} options={{ title: 'Sync & devices' }} />
    </Stack.Navigator>
  );
}

function AuthenticatedTabs() {
  // Invites and notifications are the server's; a device used without an account has none.
  const { accountless, offlineCapable } = useAuth();
  const unreadCount = useUnreadCount(!accountless);

  return (
    <Tab.Navigator screenOptions={{ headerShown: false }}>
      <Tab.Screen name="ProjectsTab" component={ProjectsStack} options={{ title: 'Projects' }} />
      <Tab.Screen name="SearchTab" component={SearchStack} options={{ title: 'Search' }} />
      {accountless ? null : (
      <Tab.Screen
        name="NotificationsTab"
        component={NotificationsStack}
        options={{
          title: 'Notifications',
          tabBarBadge: unreadCount > 0 ? unreadCount : undefined,
        }}
      />
      )}
      {offlineCapable ? <Tab.Screen name="SyncTab" component={SyncStack} options={{ title: 'Sync' }} /> : null}
    </Tab.Navigator>
  );
}

export function RootNavigator() {
  const { status } = useAuth();

  if (status === 'loading') {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator />
      </View>
    );
  }

  if (status === 'needs-server') {
    return (
      <Stack.Navigator>
        <Stack.Screen name="ServerSetup" component={ServerSetupScreen} options={{ headerShown: false }} />
      </Stack.Navigator>
    );
  }

  if (status === 'needs-login') {
    return (
      <Stack.Navigator>
        <Stack.Screen name="Login" component={LoginScreen} options={{ headerShown: false }} />
      </Stack.Navigator>
    );
  }

  return <AuthenticatedTabs />;
}
