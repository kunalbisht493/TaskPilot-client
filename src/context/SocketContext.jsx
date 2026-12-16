import React, { createContext, useContext, useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { useAuth } from './AuthContext';

const SocketContext = createContext(null);

const SOCKET_SERVER_URL =
  import.meta.env.VITE_WS_URL ||
  (typeof window !== 'undefined' && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1'
    ? window.location.origin
    : 'http://localhost:5001');

// Module-level singleton to prevent duplicate socket instances across renders/remounts
let socketInstance = null;

function getStoredHandshakeAuth() {
  if (typeof window === 'undefined') return {};
  try {
    return {
      conversationId: window.localStorage.getItem('taskpilot_conversation_id'),
      sessionId: window.localStorage.getItem('taskpilot_session_id'),
    };
  } catch {
    return {};
  }
}

export function getSocket() {
  if (typeof window === 'undefined') return null;
  if (!socketInstance) {
    socketInstance = io(SOCKET_SERVER_URL, {
      withCredentials: true,
      transports: ['websocket', 'polling'],
      reconnectionAttempts: 10,
      reconnectionDelay: 1000,
      autoConnect: false,
      auth: getStoredHandshakeAuth(),
    });
  }
  return socketInstance;
}

export function updateSocketAuth(authData) {
  if (socketInstance) {
    socketInstance.auth = { ...(socketInstance.auth || {}), ...authData };
  }
}

export function SocketProvider({ children }) {
  const { isAuthenticated, loading: authLoading } = useAuth();
  const socket = getSocket();
  const [isConnected, setIsConnected] = useState(() => (socket ? socket.connected : false));
  const [connectionError, setConnectionError] = useState(null);
  const [joinError, setJoinError] = useState(null);

  useEffect(() => {
    if (!socket) return;

    const onConnect = () => {
      console.log('[Socket] Connected to server, socket ID:', socket.id);
      setIsConnected(true);
      setConnectionError(null);
      setJoinError(null);
    };

    const onDisconnect = (reason) => {
      console.log('[Socket] Disconnected from server:', reason);
      setIsConnected(false);
    };

    const onConnectError = (err) => {
      const message = err?.message || 'Socket connection failed';
      console.warn('[Socket] Connection error:', message);
      setIsConnected(false);
      setConnectionError(message);
    };

    const onJoinError = (data) => {
      const message = data?.error || 'Forbidden: Unable to join conversation room.';
      console.warn('[Socket] Join error:', message);
      setJoinError({ conversationId: data?.conversationId || null, error: message });
    };

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('connect_error', onConnectError);
    socket.on('join_error', onJoinError);

    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('connect_error', onConnectError);
      socket.off('join_error', onJoinError);
    };
  }, [socket]);

  // Connect only after authentication; disconnect on logout
  useEffect(() => {
    if (!socket || authLoading) return;
    if (isAuthenticated) {
      updateSocketAuth(getStoredHandshakeAuth());
      if (!socket.connected) {
        socket.connect();
      }
    } else if (socket.connected) {
      socket.disconnect();
    }
  }, [socket, isAuthenticated, authLoading]);

  return (
    <SocketContext.Provider value={{ socket, isConnected, connectionError, joinError, updateSocketAuth }}>
      {children}
    </SocketContext.Provider>
  );
}

export function useSocket() {
  const context = useContext(SocketContext);
  if (!context) {
    throw new Error('useSocket must be used within a SocketProvider');
  }
  return context;
}
