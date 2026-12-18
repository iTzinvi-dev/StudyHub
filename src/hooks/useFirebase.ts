import { useState, useEffect, useCallback, useRef } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import {
  auth,
  signInWithGoogle as fbSignInWithGoogle,
  signOutUser as fbSignOutUser,
  getOrCreateUserProfile,
  updateUserInFirestore,
  subscribeUserProfile,
  logFocusSession as fbLogFocusSession,
  setupRealtimePresence,
  updatePresence,
  subscribeRoomPresence,
  subscribeUserSessions,
  consumeFreezeTicket as fbConsumeFreezeTicket,
  FocusSessionRecord,
  testFirebaseConnection
} from '../lib/firebase';
import { UserProfile, RoomMember } from '../types';
import { safeGetItem, safeSetItem, safeRemoveItem } from '../utils/storage';
import { generateSessionId } from '../utils/secureId';
import { localDateStr, nextFocusStats } from '../utils/dates';

const GUEST_SESSIONS_KEY = 'zenbonfire_guest_sessions';

function readGuestProfile(fallback: UserProfile): UserProfile {
  const saved = safeGetItem('zenbonfire_user');
  if (!saved) return fallback;
  try {
    const parsed = JSON.parse(saved) as UserProfile;
    if (typeof parsed?.id === 'string' && parsed.id.startsWith('guest_')) return parsed;
  } catch {
    // ignore
  }
  return fallback;
}

function readGuestSessions(): { records: FocusSessionRecord[]; byDate: Record<string, number> } {
  const saved = safeGetItem(GUEST_SESSIONS_KEY);
  if (!saved) return { records: [], byDate: {} };
  try {
    const parsed = JSON.parse(saved) as { records?: FocusSessionRecord[]; byDate?: Record<string, number> };
    return {
      records: Array.isArray(parsed.records) ? parsed.records : [],
      byDate: parsed.byDate && typeof parsed.byDate === 'object' ? parsed.byDate : {}
    };
  } catch {
    return { records: [], byDate: {} };
  }
}

export function useFirebase(defaultUser: UserProfile, activeRoomId: string = 'public_lounge') {
  const [user, setUser] = useState<UserProfile>(() => readGuestProfile(defaultUser));
  const [loading, setLoading] = useState(true);
  const [isAfk, setIsAfk] = useState(false);
  const [liveMembers, setLiveMembers] = useState<RoomMember[]>([]);
  const [sessionRecords, setSessionRecords] = useState<FocusSessionRecord[]>([]);
  const [sessionsByDate, setSessionsByDate] = useState<Record<string, number>>({});
  const [loadingSessions, setLoadingSessions] = useState(false);

  const activeRoomIdRef = useRef(activeRoomId);
  activeRoomIdRef.current = activeRoomId;

  const userRef = useRef(user);
  userRef.current = user;

  // 1. Validate connection on boot
  useEffect(() => {
    testFirebaseConnection();
  }, []);

  // 2. Auth State Listener & Real-time Profile Sync
  useEffect(() => {
    let profileUnsub: (() => void) | null = null;
    let presenceUnsub: (() => void) | null = null;
    let generation = 0;

    const clearProfile = () => {
      if (profileUnsub) profileUnsub();
      profileUnsub = null;
      if (presenceUnsub) presenceUnsub();
      presenceUnsub = null;
    };

    const authUnsub = onAuthStateChanged(auth, async (fbUser) => {
      const gen = ++generation;
      clearProfile();
      setLoading(true);
      if (fbUser) {
        try {
          const profile = await getOrCreateUserProfile(fbUser);
          if (gen !== generation) return;
          setUser(profile);
          safeSetItem('zenbonfire_user', JSON.stringify(profile));
          setSessionRecords([]);
          setSessionsByDate({});

          presenceUnsub = await setupRealtimePresence(
            fbUser.uid,
            profile.name,
            profile.avatarId,
            activeRoomIdRef.current
          );

          const stopProfile = subscribeUserProfile(fbUser.uid, (updatedProfile) => {
            setUser(updatedProfile);
            safeSetItem('zenbonfire_user', JSON.stringify(updatedProfile));
          });

          setLoadingSessions(true);
          const stopSessions = subscribeUserSessions(fbUser.uid, (byDate, records) => {
            setSessionsByDate(byDate);
            setSessionRecords(records);
            setLoadingSessions(false);
          });

          profileUnsub = () => {
            stopProfile();
            stopSessions();
          };
        } catch (err) {
          if (gen === generation) console.error('Failed to sync authenticated user profile:', err);
        }
      } else {
        safeRemoveItem('zenbonfire_user');
        const guest = readGuestProfile(defaultUser);
        setUser(guest);
        const stored = readGuestSessions();
        setSessionRecords(stored.records);
        setSessionsByDate(stored.byDate);
        setLoadingSessions(false);
      }
      if (gen === generation) setLoading(false);
    });

    return () => {
      generation += 1;
      authUnsub();
      clearProfile();
    };
  }, [defaultUser]);

  // 3. Real-time Presence Engine (AFK Radar & Heartbeat)
  useEffect(() => {
    const currentUid = auth.currentUser?.uid || user.id;

    const syncPresence = (hiddenState: boolean) => {
      const u = userRef.current;
      const statusText = hiddenState ? '[AFK / Away]' : (u.status || '[Studying]');
      updatePresence(
        currentUid,
        statusText,
        hiddenState,
        activeRoomIdRef.current,
        u.name,
        u.avatarId,
        {
          todayMinutes: u.todayMinutes,
          streak: u.streak,
          totalFocusHours: u.totalFocusHours,
          currentTask: u.status
        }
      );
    };

    const handleVisibilityState = () => {
      const hidden = document.visibilityState === 'hidden';
      setIsAfk(hidden);
      syncPresence(hidden);
    };

    const handleBeforeUnload = () => {
      syncPresence(true);
    };

    // Immediate presence update
    syncPresence(isAfk);

    // Heartbeat every 40s to keep lastSeen active in room
    const heartbeatInterval = setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        syncPresence(false);
      }
    }, 40000);

    document.addEventListener('visibilitychange', handleVisibilityState);
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      clearInterval(heartbeatInterval);
      document.removeEventListener('visibilitychange', handleVisibilityState);
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [user.id, isAfk, activeRoomId]);

  // 4. Update presence on room change
  useEffect(() => {
    const currentUid = auth.currentUser?.uid || user.id;
    updatePresence(
      currentUid,
      isAfk ? '[AFK / Away]' : (user.status || '[Studying]'),
      isAfk,
      activeRoomId,
      user.name,
      user.avatarId,
      {
        todayMinutes: user.todayMinutes,
        streak: user.streak,
        totalFocusHours: user.totalFocusHours,
        currentTask: user.status
      }
    );
  }, [activeRoomId]);

  // 5. Subscribe to Real-time Members Presence in the current Room
  useEffect(() => {
    const myUid = auth.currentUser?.uid || user.id;
    const unsubscribe = subscribeRoomPresence(activeRoomId, (members) => {
      setLiveMembers(members);
    }, myUid);
    return () => unsubscribe();
  }, [activeRoomId, user.id]);

  // 6. Sign In with Google
  const signInWithGoogle = useCallback(async () => {
    try {
      const profile = await fbSignInWithGoogle();
      if (profile) {
        setUser(profile);
        safeSetItem('zenbonfire_user', JSON.stringify(profile));
        safeSetItem('zenbonfire_onboarded', 'true');
        await setupRealtimePresence(profile.id, profile.name, profile.avatarId, activeRoomIdRef.current);
      }
      return profile;
    } catch (err) {
      console.error('Google sign-in error:', err);
      throw err;
    }
  }, []);

  // 7. Sign Out
  const signOut = useCallback(async () => {
    await fbSignOutUser();
    setUser(defaultUser);
    safeRemoveItem('zenbonfire_user');
  }, [defaultUser]);

  // 8. Update User Profile in Real-time
  const updateUser = useCallback(async (updated: UserProfile) => {
    setUser(updated);
    safeSetItem('zenbonfire_user', JSON.stringify(updated));
    const currentUid = auth.currentUser?.uid || updated.id;
    if (auth.currentUser) {
      await updateUserInFirestore(auth.currentUser.uid, updated);
    }
    await updatePresence(
      currentUid,
      updated.status || '[Studying]',
      isAfk,
      activeRoomIdRef.current,
      updated.name,
      updated.avatarId,
      {
        todayMinutes: updated.todayMinutes,
        streak: updated.streak,
        totalFocusHours: updated.totalFocusHours,
        currentTask: updated.status
      }
    );
  }, [isAfk]);

  // 9. Log Focus Session & Increment Streak on 4-hour Daily Target
  const logFocusSession = useCallback(async (minutes: number, phase: string = 'DEEP WORK PHASE') => {
    const localNext = nextFocusStats({
      totalHours: user.totalFocusHours,
      streak: user.streak,
      todayMinutes: user.todayMinutes,
      lastFocusDate: user.lastFocusDate,
      lastStreakDate: user.lastStreakDate,
      frozenDays: user.frozenDays,
      sessionMinutes: minutes
    });
    let result = {
      newTotalHours: localNext.totalHours,
      newStreak: localNext.streak,
      targetMet: localNext.targetMet
    };
    let wroteRemote = false;

    if (auth.currentUser) {
      try {
        result = await fbLogFocusSession(auth.currentUser.uid, minutes, phase);
        wroteRemote = true;
      } catch (err) {
        console.warn('Logging session to Firebase error:', err);
      }
    }

    if (!wroteRemote) {
      const newRecord: FocusSessionRecord = {
        id: generateSessionId(),
        minutes,
        hours: localNext.hoursAdded,
        date: localNext.lastFocusDate,
        phase,
        createdAt: new Date().toISOString()
      };
      const records = [newRecord, ...sessionRecords];
      const byDate = {
        ...sessionsByDate,
        [localNext.lastFocusDate]: Math.round(((sessionsByDate[localNext.lastFocusDate] || 0) + localNext.hoursAdded) * 10) / 10
      };
      setSessionRecords(records);
      setSessionsByDate(byDate);
      safeSetItem(GUEST_SESSIONS_KEY, JSON.stringify({ records, byDate }));
    }

    const updatedUser: UserProfile = {
      ...user,
      totalFocusHours: result.newTotalHours,
      streak: result.newStreak,
      todayMinutes: localNext.todayMinutes,
      lastFocusDate: localNext.lastFocusDate,
      lastStreakDate: result.targetMet ? localNext.lastStreakDate : user.lastStreakDate
    };
    setUser(updatedUser);
    if (!auth.currentUser) safeSetItem('zenbonfire_user', JSON.stringify(updatedUser));

    return result;
  }, [user, sessionRecords, sessionsByDate]);

  const useFreezeTicket = useCallback(async (): Promise<{ ok: boolean; message: string }> => {
    const today = localDateStr();
    if ((user.frozenDays || []).includes(today)) {
      return { ok: true, message: 'Today is already frozen.' };
    }
    if ((user.freezeTickets || 0) <= 0) {
      return { ok: false, message: 'No freeze tickets left.' };
    }
    if (!auth.currentUser) {
      const updated: UserProfile = {
        ...user,
        freezeTickets: user.freezeTickets - 1,
        frozenDays: [...(user.frozenDays || []), today]
      };
      setUser(updated);
      safeSetItem('zenbonfire_user', JSON.stringify(updated));
      return { ok: true, message: 'Today is frozen. A missed day you froze will not reset your streak.' };
    }
    try {
      await fbConsumeFreezeTicket(auth.currentUser.uid);
      return { ok: true, message: 'Today is frozen. A missed day you froze will not reset your streak.' };
    } catch {
      return { ok: false, message: 'Could not use a freeze ticket.' };
    }
  }, [user]);

  return {
    user,
    loading,
    isAfk,
    liveMembers,
    signInWithGoogle,
    signOut,
    updateUser,
    logFocusSession,
    useFreezeTicket,
    sessionRecords,
    sessionsByDate,
    loadingSessions
  };
}
