import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut as fbSignOut,
  onAuthStateChanged,
  User as FirebaseUser
} from 'firebase/auth';
import {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  collection,
  addDoc,
  deleteDoc,
  getDocs,
  onSnapshot,
  getDocFromServer,
  query,
  where,
  orderBy,
  limit,
  deleteField,
  serverTimestamp
} from 'firebase/firestore';
import { getDatabase, ref, onValue, set, onDisconnect } from 'firebase/database';
import firebaseConfig from '../../firebase-applet-config.json';
import { UserProfile, RoomMember, Room } from '../types';
import { generateRoomCode } from '../utils/secureId';
import { addDays, localDateStr, nextFocusStats, streakIsBroken } from '../utils/dates';

// 1. Initialize Firebase App
const app = !getApps().length ? initializeApp(firebaseConfig) : getApp();

// 2. Initialize Firestore explicitly with the configured firestoreDatabaseId
export const db = firebaseConfig.firestoreDatabaseId
  ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
  : getFirestore(app);

// 3. Initialize Firebase Auth with Google Provider
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

// 4. Initialize Realtime Database for Presence Engine
let rtdbInstance: ReturnType<typeof getDatabase> | null = null;
const candidateRtdbUrls = [
  (firebaseConfig as any).databaseURL,
  `https://${firebaseConfig.projectId}-default-rtdb.asia-southeast1.firebasedatabase.app`,
  `https://${firebaseConfig.projectId}-default-rtdb.firebaseio.com`,
  `https://${firebaseConfig.projectId}.firebaseio.com`
].filter(Boolean);

for (const candidateUrl of candidateRtdbUrls) {
  try {
    const inst = getDatabase(app, candidateUrl);
    if (inst) {
      rtdbInstance = inst;
      break;
    }
  } catch {
    // try next candidate URL
  }
}
if (!rtdbInstance) {
  try {
    rtdbInstance = getDatabase(app);
  } catch {
    // optional RTDB fallback
  }
}
export const rtdb = rtdbInstance;

// 5. Error Handling adhering to Firebase Skill
export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
  shouldThrow = true
) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
    },
    operationType,
    path,
  };
  console.warn('Firestore Operation Notice: ', JSON.stringify(errInfo));
  if (shouldThrow) {
    throw new Error(JSON.stringify(errInfo));
  }
}

// 6. Test Firestore Connection on Boot
export async function testFirebaseConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.warn('Firebase client offline, check network connection.');
    }
  }
}

function frozenDayList(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value as Record<string, unknown>);
}

function mapUserProfile(uid: string, data: Record<string, unknown>, fbUser?: { displayName?: string | null }): UserProfile {
  const todayStr = localDateStr();
  const sameDay = data.lastFocusDate === todayStr;
  const freezeTickets = typeof data.freezeTickets === 'number' ? data.freezeTickets : 2;
  return {
    id: uid,
    name: (typeof data.name === 'string' && data.name) || fbUser?.displayName || 'Focus Scholar',
    username: (typeof data.username === 'string' && data.username)
      || (fbUser?.displayName ? fbUser.displayName.toLowerCase().replace(/\s+/g, '_') : 'scholar_' + uid.slice(0, 5)),
    bio: typeof data.bio === 'string' ? data.bio : 'Deliberate 4-hour cognitive craft in the sanctuary.',
    gender: (data.gender as UserProfile['gender']) || 'non-binary',
    avatarId: (data.defaultAvatar as UserProfile['avatarId']) || (data.avatarId as UserProfile['avatarId']) || 'boy1',
    status: (typeof data.currentStatus === 'string' && data.currentStatus) || '[Studying]',
    streak: typeof data.currentStreak === 'number' ? data.currentStreak : 0,
    freezeTickets,
    totalFocusHours: typeof data.totalHours === 'number' ? data.totalHours : 0,
    dailyGoalHours: typeof data.dailyGoalHours === 'number' && data.dailyGoalHours > 0 ? data.dailyGoalHours : 4,
    todayMinutes: sameDay && typeof data.todayMinutes === 'number' ? data.todayMinutes : 0,
    createdAt: typeof data.createdAt === 'string' ? data.createdAt : new Date().toISOString(),
    lastFocusDate: typeof data.lastFocusDate === 'string' ? data.lastFocusDate : undefined,
    lastStreakDate: typeof data.lastStreakDate === 'string' ? data.lastStreakDate : undefined,
    frozenDays: frozenDayList(data.frozenDays)
  };
}

const streakMigrations = new Set<string>();

async function repairStreakState(uid: string, data: Record<string, unknown>): Promise<void> {
  if (streakMigrations.has(uid)) return;
  const today = localDateStr();
  const frozen = frozenDayList(data.frozenDays);
  const streak = typeof data.currentStreak === 'number' ? data.currentStreak : 0;
  const lastStreakDate = typeof data.lastStreakDate === 'string' ? data.lastStreakDate : undefined;
  const lastFocusDate = typeof data.lastFocusDate === 'string' ? data.lastFocusDate : undefined;
  const anchor = lastStreakDate || lastFocusDate;
  const broken = streak > 0 && !!anchor && streakIsBroken(anchor, today, frozen);
  const needsAnchor = streak > 0 && !lastStreakDate && !!lastFocusDate && !broken;
  if (!broken && !needsAnchor && !data.email) return;

  streakMigrations.add(uid);
  try {
    const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
    if (data.email) patch.email = deleteField();
    if (broken) patch.currentStreak = 0;
    if (needsAnchor && lastFocusDate) {
      patch.lastStreakDate = lastFocusDate === today ? addDays(today, -1) : lastFocusDate;
    }
    await updateDoc(doc(db, 'users', uid), patch);
  } catch (error) {
    console.warn('Streak repair notice:', error);
  } finally {
    streakMigrations.delete(uid);
  }
}

// 7. Google Sign-In & Profile Sync with Race-Condition Guard
const inFlightProfileCreations = new Map<string, Promise<UserProfile>>();

export async function signInWithGoogle(): Promise<UserProfile | null> {
  try {
    const result = await signInWithPopup(auth, googleProvider);
    const fbUser = result.user;
    return await getOrCreateUserProfile(fbUser);
  } catch (error) {
    console.error('Google Sign-in failed:', error);
    throw error;
  }
}

export async function signOutUser(): Promise<void> {
  try {
    if (auth.currentUser) {
      await updatePresence(auth.currentUser.uid, '[AFK / Away]', true, 'public_lounge');
    }
    await fbSignOut(auth);
  } catch (error) {
    console.error('Sign out error:', error);
  }
}

/**
 * Reliably checks if a user document exists in Cloud Firestore (users collection)
 * upon login and creates it with default fields (uid, name, defaultAvatar, bio, currentStatus, totalHours, currentStreak)
 * if it does not.
 * Protected with in-flight mutex to prevent race conditions during asynchronous profile creation.
 */
export async function getOrCreateUserProfile(fbUser: FirebaseUser): Promise<UserProfile> {
  const existingPromise = inFlightProfileCreations.get(fbUser.uid);
  if (existingPromise) {
    return await existingPromise;
  }

  const creationPromise = (async () => {
    const userRef = doc(db, 'users', fbUser.uid);
    try {
      const snap = await getDoc(userRef);
      if (snap.exists()) {
        const data = snap.data();
        await repairStreakState(fbUser.uid, data);
        const fresh = await getDoc(userRef);
        return mapUserProfile(fbUser.uid, (fresh.exists() ? fresh.data() : data) as Record<string, unknown>, fbUser);
      } else {
        const newProfileDoc = {
          uid: fbUser.uid,
          name: (fbUser.displayName || 'Focus Scholar').slice(0, 80),
          username: (fbUser.displayName ? fbUser.displayName.toLowerCase().replace(/\s+/g, '_') : 'scholar_' + fbUser.uid.slice(0, 5)).slice(0, 40),
          defaultAvatar: 'boy1',
          bio: 'Deliberate 4-hour cognitive craft in the sanctuary.',
          currentStatus: '[Studying]',
          totalHours: 0,
          currentStreak: 0,
          gender: 'non-binary',
          freezeTickets: 2,
          todayMinutes: 0,
          dailyGoalHours: 4,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        await setDoc(userRef, newProfileDoc);
        return mapUserProfile(fbUser.uid, newProfileDoc, fbUser);
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `users/${fbUser.uid}`, false);
      throw error;
    }
  })();

  inFlightProfileCreations.set(fbUser.uid, creationPromise);
  try {
    return await creationPromise;
  } finally {
    inFlightProfileCreations.delete(fbUser.uid);
  }
}

export async function updateUserInFirestore(uid: string, updates: Partial<UserProfile>): Promise<void> {
  const userRef = doc(db, 'users', uid);
  try {
    await updateDoc(userRef, {
      name: (updates.name?.trim() || 'Focus Scholar').slice(0, 80),
      username: (updates.username?.trim() || 'scholar').slice(0, 40),
      bio: (updates.bio ?? '').slice(0, 500),
      gender: updates.gender || 'non-binary',
      currentStatus: (updates.status?.trim() || '[Studying]').slice(0, 80),
      defaultAvatar: updates.avatarId || 'boy1',
      ...(typeof updates.dailyGoalHours === 'number' ? { dailyGoalHours: updates.dailyGoalHours } : {}),
      email: deleteField(),
      updatedAt: new Date().toISOString()
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${uid}`, false);
  }
}

// Subscribe to current user profile in real-time
export function subscribeUserProfile(uid: string, onUpdate: (user: UserProfile) => void): () => void {
  const userRef = doc(db, 'users', uid);
  return onSnapshot(userRef, (snap) => {
    if (snap.exists()) {
      const data = snap.data();
      void repairStreakState(uid, data);
      onUpdate(mapUserProfile(uid, data));
    }
  }, (err) => {
    handleFirestoreError(err, OperationType.GET, `users/${uid}`, false);
  });
}

// 8. Focus Session Logging & Consistency Heatmap
export async function logFocusSession(
  userId: string,
  sessionMinutes: number,
  phase: string = 'DEEP WORK PHASE'
): Promise<{ newTotalHours: number; newStreak: number; targetMet: boolean }> {
  const userRef = doc(db, 'users', userId);
  const sessionCol = collection(db, 'users', userId, 'sessions');

  try {
    const snap = await getDoc(userRef);
    const data = snap.exists() ? snap.data() : {};
    const profile = mapUserProfile(userId, data);
    const boundedMinutes = Math.min(300, Math.max(1, Math.round(sessionMinutes)));
    const next = nextFocusStats({
      totalHours: profile.totalFocusHours,
      streak: profile.streak,
      todayMinutes: profile.todayMinutes,
      lastFocusDate: profile.lastFocusDate,
      lastStreakDate: profile.lastStreakDate,
      frozenDays: profile.frozenDays,
      sessionMinutes: boundedMinutes
    });

    await addDoc(sessionCol, {
      userId,
      minutes: boundedMinutes,
      hours: next.hoursAdded,
      date: next.lastFocusDate,
      phase: phase.slice(0, 80),
      createdAt: new Date().toISOString()
    });

    const streakUp = next.streak > profile.streak;
    await updateDoc(userRef, {
      totalHours: next.totalHours,
      todayMinutes: next.todayMinutes,
      lastFocusDate: next.lastFocusDate,
      currentStreak: next.streak,
      ...(next.targetMet ? { lastStreakDate: next.lastStreakDate } : {}),
      statsUpdatedAt: serverTimestamp(),
      ...(streakUp ? { streakUpdatedAt: serverTimestamp() } : {}),
      updatedAt: new Date().toISOString()
    });
    invalidateUserStats(userId);

    return { newTotalHours: next.totalHours, newStreak: next.streak, targetMet: next.targetMet };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${userId}/sessions`, false);
    throw error;
  }
}

export interface FocusSessionRecord {
  id: string;
  minutes: number;
  hours: number;
  date: string;
  phase: string;
  createdAt: string;
}

// Real-time subscription to a user's verified sessions for the Consistency Heatmap directly from Firestore
export function subscribeUserSessions(
  userId: string,
  onUpdate: (sessionsByDate: Record<string, number>, allSessions: FocusSessionRecord[]) => void
): () => void {
  const sessionCol = collection(db, 'users', userId, 'sessions');

  return onSnapshot(sessionCol, (snapshot) => {
    const sessionsByDate: Record<string, number> = {};
    const allSessions: FocusSessionRecord[] = [];

    snapshot.forEach((d) => {
      const data = d.data();
      const date = data.date;
      const hrs = typeof data.hours === 'number'
        ? data.hours
        : (typeof data.minutes === 'number' ? data.minutes / 60 : 0);

      allSessions.push({
        id: d.id,
        minutes: data.minutes || Math.round(hrs * 60),
        hours: Math.round(hrs * 10) / 10,
        date: date || '',
        phase: data.phase || 'DEEP WORK PHASE',
        createdAt: data.createdAt || ''
      });

      if (date) {
        sessionsByDate[date] = Math.round(((sessionsByDate[date] || 0) + hrs) * 10) / 10;
      }
    });

    onUpdate(sessionsByDate, allSessions);
  }, (err) => {
    console.warn('Sessions listener notice:', err.message);
  });
}

const STATS_TTL_MS = 60_000;
const userStatsCache = new Map<string, { at: number; streak: number; totalHours: number; todayMinutes: number }>();

export function invalidateUserStats(userId: string): void {
  userStatsCache.delete(userId);
}

export async function fetchUserStats(userId: string): Promise<{ streak: number; totalHours: number; todayMinutes: number }> {
  const cached = userStatsCache.get(userId);
  if (cached && Date.now() - cached.at < STATS_TTL_MS) {
    return cached;
  }
  try {
    const snap = await getDoc(doc(db, 'users', userId));
    if (snap.exists()) {
      const profile = mapUserProfile(userId, snap.data());
      const stats = {
        at: Date.now(),
        streak: profile.streak,
        totalHours: Math.round(profile.totalFocusHours * 10) / 10,
        todayMinutes: profile.todayMinutes
      };
      userStatsCache.set(userId, stats);
      return stats;
    }
  } catch (err) {
    console.warn('Error fetching stats for user:', userId, err);
  }
  return { streak: 0, totalHours: 0, todayMinutes: 0 };
}

export async function consumeFreezeTicket(uid: string): Promise<void> {
  const userRef = doc(db, 'users', uid);
  const snap = await getDoc(userRef);
  if (!snap.exists()) throw new Error('Profile not found');
  const data = snap.data();
  const tickets = typeof data.freezeTickets === 'number' ? data.freezeTickets : 2;
  if (tickets <= 0) throw new Error('No freeze tickets left');
  const today = localDateStr();
  const frozen = frozenDayList(data.frozenDays);
  if (frozen.includes(today)) return;
  await updateDoc(userRef, {
    freezeTickets: tickets - 1,
    frozenDays: { ...(data.frozenDays && typeof data.frozenDays === 'object' ? data.frozenDays : {}), [today]: true },
    updatedAt: new Date().toISOString()
  });
}

// 9. Realtime Database Presence Engine using onDisconnect() & VisibilityState
async function syncDisconnectPresence(uid: string, name: string, roomId: string) {
  if (!rtdb || !auth.currentUser || auth.currentUser.uid !== uid) return;
  try {
    const userStatusRef = ref(rtdb, `/presence/${uid}`);
    await onDisconnect(userStatusRef).set({
      uid,
      name,
      state: 'offline',
      status: '[AFK / Away]',
      isAfk: true,
      roomId,
      lastChanged: Date.now()
    });
  } catch {
    // RTDB is optional. Firestore presence is the roster.
  }
}

export async function setupRealtimePresence(
  uid: string,
  name: string,
  avatarId: string,
  roomId: string = 'public_lounge'
): Promise<() => void> {
  let unsubConnected: (() => void) | null = null;
  if (rtdb && auth.currentUser && auth.currentUser.uid === uid) {
    try {
      const connectedRef = ref(rtdb, '.info/connected');
      const userStatusRef = ref(rtdb, `/presence/${uid}`);

      unsubConnected = onValue(connectedRef, (snapshot) => {
        if (snapshot.val() === true) {
          void syncDisconnectPresence(uid, name, roomId);
          set(userStatusRef, {
            uid,
            name,
            state: 'online',
            status: '[Studying]',
            isAfk: false,
            roomId,
            lastChanged: Date.now()
          });
        }
      });
    } catch (err) {
      console.warn('RTDB presence hook notice:', err);
    }
  }

  // B. Synchronize to Firestore Presence collection for real-time room queries
  try {
    const presenceRef = doc(db, 'presence', uid);
    await setDoc(presenceRef, {
      uid,
      name: name.slice(0, 80),
      avatarId,
      status: '[Studying]',
      isAfk: false,
      roomId,
      lastSeen: new Date().toISOString()
    }, { merge: true });
  } catch (err) {
    console.warn('Firestore initial presence set notice:', err);
  }

  return () => {
    if (unsubConnected) unsubConnected();
  };
}

// Update presence dynamically when visibility changes (active -> [Studying], hidden/blurred -> [AFK / Away])
let lastPresenceUpdate = 0;
let lastPresenceStatus = '';
let lastPresenceAfk: boolean | null = null;
let lastPresenceRoomId = '';
let presenceTimeout: any = null;

export interface PresenceExtra {
  todayMinutes?: number;
  streak?: number;
  totalFocusHours?: number;
  currentTask?: string;
}

export async function updatePresence(
  uid: string,
  status: string,
  isAfk: boolean,
  roomId: string = 'public_lounge',
  name?: string,
  avatarId?: string,
  extra?: PresenceExtra
) {
  const now = Date.now();
  const isHeartbeat = (now - lastPresenceUpdate) >= 30000;

  // If status, afk, and room are identical and it's not time for a heartbeat, skip redundant write
  if (!isHeartbeat && lastPresenceStatus === status && lastPresenceAfk === isAfk && lastPresenceRoomId === roomId) {
    return;
  }

  // Throttle writes: at most once every 2 seconds unless heartbeat
  if (!isHeartbeat && (now - lastPresenceUpdate < 2000)) {
    if (presenceTimeout) clearTimeout(presenceTimeout);
    presenceTimeout = setTimeout(() => {
      updatePresence(uid, status, isAfk, roomId, name, avatarId, extra);
    }, 2200);
    return;
  }

  lastPresenceUpdate = now;
  lastPresenceStatus = status;
  lastPresenceAfk = isAfk;
  lastPresenceRoomId = roomId;

  // 1. Update Firestore Realtime Presence
  try {
    const presenceRef = doc(db, 'presence', uid);
    await setDoc(presenceRef, {
      uid,
      name: (name || auth.currentUser?.displayName || 'Focus Scholar').slice(0, 80),
      avatarId: avatarId || 'boy1',
      status: isAfk ? '[AFK / Away]' : (status || '[Studying]'),
      isAfk,
      roomId,
      lastSeen: new Date().toISOString(),
      ...(extra?.todayMinutes !== undefined ? { todayMinutes: extra.todayMinutes } : {}),
      ...(extra?.streak !== undefined ? { streak: extra.streak } : {}),
      ...(extra?.totalFocusHours !== undefined ? { totalFocusHours: extra.totalFocusHours } : {}),
      ...(extra?.currentTask ? { currentTask: extra.currentTask } : {})
    }, { merge: true });
  } catch (err) {
    console.warn('Firestore presence update notice:', err);
  }

  if (rtdb && auth.currentUser && auth.currentUser.uid === uid) {
    try {
      const userStatusRef = ref(rtdb, `/presence/${uid}`);
      const displayName = name || auth.currentUser.displayName || 'Focus Scholar';
      set(userStatusRef, {
        uid,
        name: displayName,
        state: isAfk ? 'away' : 'online',
        status: isAfk ? '[AFK / Away]' : status,
        isAfk,
        roomId,
        lastChanged: Date.now()
      });
      void syncDisconnectPresence(uid, displayName, roomId);
    } catch {
      // Optional RTDB
    }
  }
}

// Subscribe to real-time presence filtered by room with staleness guard
export function subscribeRoomPresence(
  roomId: string,
  onMembersUpdate: (members: RoomMember[]) => void,
  myUid?: string
): () => void {
  const presenceCol = collection(db, 'presence');
  const q = query(presenceCol, where('roomId', '==', roomId), limit(100));

  return onSnapshot(q, (snapshot) => {
    const list: RoomMember[] = [];
    const currentUid = myUid || auth.currentUser?.uid;
    const now = Date.now();

    snapshot.forEach((d) => {
      const data = d.data();
      const memberRoom = data.roomId || 'public_lounge';
      const lastSeenMs = data.lastSeen ? new Date(data.lastSeen).getTime() : 0;
      // Remove users who stay away a long time (inactive for > 3 min, or afk for > 2 min)
      const isAwayLongTime = data.isAfk
        ? (!lastSeenMs || (now - lastSeenMs) > 2 * 60 * 1000)
        : (lastSeenMs > 0 && (now - lastSeenMs) > 3 * 60 * 1000);

      const matchesRoom =
        roomId === 'public_lounge'
          ? (memberRoom === 'public_lounge' || !data.roomId)
          : memberRoom === roomId;

      if (matchesRoom && !isAwayLongTime) {
        list.push({
          id: data.uid,
          name: data.name || 'Focus Scholar',
          avatarId: (data.avatarId || 'boy1') as any,
          status: data.isAfk ? '[AFK / Away]' : (data.status || '[Studying]'),
          isAfk: !!data.isAfk,
          focusMinutesToday: typeof data.todayMinutes === 'number' ? data.todayMinutes : 0,
          isSelf: data.uid === currentUid,
          streak: typeof data.streak === 'number' ? data.streak : undefined,
          totalHours: typeof data.totalFocusHours === 'number' ? data.totalFocusHours : undefined,
          currentTask: data.currentTask || data.status,
          lastSeen: data.lastSeen
        });
      }
    });

    onMembersUpdate(list);
  }, (err) => {
    console.warn('Room presence listener notice:', err.message);
  });
}

// Subscribe to real-time authenticated users in Zen Sanctuary from Firestore
export function subscribeZenModePresence(
  onMembersUpdate: (members: RoomMember[]) => void
): () => void {
  const presenceCol = collection(db, 'presence');
  const q = query(presenceCol, where('inZenMode', '==', true), limit(50));

  return onSnapshot(
    q,
    (snapshot) => {
      const list: RoomMember[] = [];
      const currentUid = auth.currentUser?.uid;
      const now = Date.now();

      snapshot.forEach((d) => {
        const data = d.data();
        const lastSeenMs = data.lastSeen ? new Date(data.lastSeen).getTime() : 0;
        const isRecent = !lastSeenMs || (now - lastSeenMs) < 25 * 60 * 1000;

        if (data.inZenMode && isRecent && !data.isAfk) {
          list.push({
            id: data.uid || d.id,
            name: data.name || 'Focus Scholar',
            avatarId: (data.avatarId || 'boy1') as any,
            status: '[In Zen Mode]',
            isAfk: false,
            focusMinutesToday: typeof data.todayMinutes === 'number' ? data.todayMinutes : 0,
            isSelf: (data.uid || d.id) === currentUid
          });
        }
      });

      onMembersUpdate(list);
    },
    (err) => {
      console.warn('Zen presence listener notice:', err.message);
    }
  );
}

// Update whether current authenticated user is active in Zen Mode in Firestore
export async function setZenModePresence(
  uid: string,
  inZen: boolean,
  roomId: string = 'public_lounge',
  name?: string,
  avatarId?: string
): Promise<void> {
  if (!uid || uid === 'usr_guest' || !auth.currentUser) return;
  try {
    const presenceRef = doc(db, 'presence', uid);
    await setDoc(
      presenceRef,
      {
        uid,
        name: (name || auth.currentUser?.displayName || 'Focus Scholar').slice(0, 80),
        avatarId: avatarId || 'boy1',
        inZenMode: inZen,
        status: inZen ? '[In Zen Mode]' : '[Studying]',
        isAfk: false,
        roomId,
        lastSeen: new Date().toISOString()
      },
      { merge: true }
    );
  } catch (err) {
    console.warn('Zen presence update notice:', err);
  }
}

// 10. Real-time Leaderboard Data (Real users from Firestore)
export function subscribeLeaderboard(
  onUpdate: (users: Array<{
    id: string;
    rank: number;
    name: string;
    username: string;
    avatarId: any;
    totalHours: number;
    streakDays: number;
    currentStatus: string;
    isCurrentUser: boolean;
  }>) => void
): () => void {
  const usersCol = collection(db, 'users');
  const q = query(usersCol, orderBy('totalHours', 'desc'), limit(30));

  return onSnapshot(q, (snapshot) => {
    const list: any[] = [];
    const currentUid = auth.currentUser?.uid;
    let rank = 1;

    snapshot.forEach((doc) => {
      const d = doc.data();
      list.push({
        id: doc.id,
        rank: rank++,
        name: d.name || 'Sanctuary Scholar',
        username: d.username || (d.name ? d.name.toLowerCase().replace(/\s+/g, '_') : 'scholar_' + doc.id.slice(0, 4)),
        avatarId: d.defaultAvatar || 'boy1',
        totalHours: Math.round((d.totalHours || 0) * 10) / 10,
        streakDays: d.currentStreak || 0,
        currentStatus: d.currentStatus || '[Studying]',
        isCurrentUser: doc.id === currentUid
      });
    });

    onUpdate(list);
  }, (err) => {
    console.warn('Leaderboard listener notice:', err.message);
  });
}

// 11. Real-time Rooms Management
export async function createSanctuaryRoom(
  name: string,
  isPrivate: boolean
): Promise<Room> {
  if (!auth.currentUser) {
    throw new Error('Sign in to create a room');
  }
  const code = generateRoomCode();
  const newRoom: Room = {
    id: `room_${code}`,
    name,
    code,
    isPrivate,
    memberCount: 1,
    description: `Private sanctuary room created by ${auth.currentUser?.displayName || 'Scholar'}.`
  };

  try {
    await setDoc(doc(db, 'rooms', newRoom.id), {
      ...newRoom,
      createdBy: auth.currentUser.uid,
      createdAt: new Date().toISOString()
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `rooms/${newRoom.id}`, false);
    throw err;
  }

  return newRoom;
}

export async function findRoomByCode(code: string): Promise<Room | null> {
  try {
    const snap = await getDocFromServer(doc(db, 'rooms', `room_${code.trim().toUpperCase()}`));
    if (snap.exists()) {
      return snap.data() as Room;
    }
  } catch {
    // Check fallback
  }
  return null;
}

// 12. 7-Day Routine / Habit Matrix Firestore Integration
export interface HabitRecord {
  id: string;
  habitName: string;
  completedDates: string[]; // ['2026-10-09', '2026-10-10']
  targetValue?: number; // e.g. 30 (e.g. 30 minutes of reading)
  targetUnit?: string; // e.g. 'mins', 'pages', 'km', 'reps'
  dailyProgress?: Record<string, number>; // dateStr -> value logged for that day, e.g. {'2026-10-11': 30}
  createdAt?: string;
  order?: number;
}

export function subscribeUserHabits(
  userId: string,
  onUpdate: (habits: HabitRecord[]) => void
): () => void {
  // If guest or not signed in, do not attach Firestore listener (relies on fast local storage & backend sync)
  if (!userId || userId === 'guest' || userId.startsWith('usr_guest') || !auth.currentUser) {
    return () => {};
  }

  const habitsCol = collection(db, 'users', userId, 'habits');

  return onSnapshot(
    habitsCol,
    (snapshot) => {
      const habits: HabitRecord[] = [];
      snapshot.forEach((d) => {
        const data = d.data();
        const rawName = (data.habitName || '').trim() || 'Routine';
        const lowerName = rawName.toLowerCase();
        const defaultTarget = lowerName.includes('reading') ? 30 : lowerName.includes('study') ? 60 : lowerName.includes('workout') ? 45 : 30;

        habits.push({
          id: d.id,
          habitName: rawName,
          completedDates: Array.isArray(data.completedDates) ? data.completedDates : [],
          targetValue: typeof data.targetValue === 'number' && data.targetValue > 0 ? data.targetValue : defaultTarget,
          targetUnit: typeof data.targetUnit === 'string' && data.targetUnit.trim() ? data.targetUnit.trim() : 'mins',
          dailyProgress: data.dailyProgress && typeof data.dailyProgress === 'object' ? data.dailyProgress : {},
          createdAt: data.createdAt || '',
          order: typeof data.order === 'number' ? data.order : 0
        });
      });
      habits.sort((a, b) => ((a.order ?? 0) - (b.order ?? 0)) || a.id.localeCompare(b.id));
      onUpdate(habits);
    },
    (err) => {
      console.warn('Habits listener notice:', err.message);
    }
  );
}

export async function saveHabitToFirestore(
  userId: string,
  habit: {
    id?: string;
    habitName: string;
    completedDates: string[];
    targetValue?: number;
    targetUnit?: string;
    dailyProgress?: Record<string, number>;
    order?: number;
    createdAt?: string;
  }
): Promise<string> {
  const habitId = habit.id || `habit_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  // Guest and unauthenticated operations are handled locally and via /api/tracker/sync
  if (!auth.currentUser || !userId || userId === 'guest' || userId.startsWith('usr_guest')) {
    return habitId;
  }

  const habitRef = doc(db, 'users', userId, 'habits', habitId);
  try {
    await setDoc(
      habitRef,
      {
        habitName: habit.habitName.trim().slice(0, 80) || 'Routine',
        completedDates: habit.completedDates,
        targetValue: typeof habit.targetValue === 'number' && habit.targetValue > 0 ? habit.targetValue : 30,
        targetUnit: habit.targetUnit || 'mins',
        dailyProgress: habit.dailyProgress || {},
        order: habit.order ?? 0,
        createdAt: habit.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      { merge: true }
    );
    return habitId;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${userId}/habits/${habitId}`, false);
    return habitId;
  }
}

export async function deleteHabitFromFirestore(
  userId: string,
  habitId: string
): Promise<void> {
  if (!auth.currentUser || !userId || userId === 'guest' || userId.startsWith('usr_guest')) {
    return;
  }

  const habitRef = doc(db, 'users', userId, 'habits', habitId);
  try {
    await deleteDoc(habitRef);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `users/${userId}/habits/${habitId}`, false);
  }
}

export async function syncLocalHabitsToFirestore(
  userId: string,
  habits: HabitRecord[]
): Promise<void> {
  if (!auth.currentUser || !userId || userId === 'guest' || userId.startsWith('usr_guest')) {
    return;
  }
  for (const h of habits) {
    try {
      await saveHabitToFirestore(userId, h);
    } catch {
      // ignore
    }
  }
}
