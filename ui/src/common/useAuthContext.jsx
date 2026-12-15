import React, { useEffect, useReducer } from "react";
import apiService from "../services/api.service";

export const initialState = {
  user: null,
  initializing: true,
  loading: false,
  errorMessage: null,
};

const AuthStateContext = React.createContext();

export function useAuthState() {
  const context = React.useContext(AuthStateContext);
  if (context === undefined) {
    throw new Error("useAuthState must be used within an AuthProvider");
  }
  return context;
}

export const AuthProvider = ({ children }) => {
  const [state, dispatch] = useReducer(authReducer, initialState);

  useEffect(() => {
    apiService.setUnauthorizedHandler(() => {
      dispatch({ type: "LOGOUT" });
    });

    let active = true;
    apiService
      .getMe()
      .then((user) => {
        if (!active) return;
        dispatch({ type: "SESSION_RESTORED", payload: { user } });
      })
      .catch(() => {
        if (!active) return;
        dispatch({ type: "SESSION_RESTORED", payload: { user: null } });
      });

    return () => {
      active = false;
    };
  }, []);

  return (
    <AuthStateContext.Provider value={{ state, dispatch }}>
      {children}
    </AuthStateContext.Provider>
  );
};

function authReducer(state, action) {
  switch (action.type) {
    case "SESSION_RESTORED":
      return {
        ...state,
        user: action.payload.user || null,
        initializing: false,
        errorMessage: null,
      };
    case "REQUEST_LOGIN":
      return {
        ...state,
        loading: true,
        errorMessage: null,
      };
    case "LOGIN_SUCCESS":
      return {
        ...state,
        user: action.payload.user,
        initializing: false,
        loading: false,
        errorMessage: null,
      };
    case "LOGOUT":
      return {
        ...state,
        user: null,
        initializing: false,
        loading: false,
      };
    case "LOGIN_ERROR":
      return {
        ...state,
        loading: false,
        errorMessage: action.error,
      };
    case "CLEAR_ERROR":
      return {
        ...state,
        errorMessage: null,
      };
    default:
      throw new Error(`Unhandled action type: ${action.type}`);
  }
}
