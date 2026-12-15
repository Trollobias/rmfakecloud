import apiService from "../services/api.service";

export async function loginUser(dispatch, loginPayload) {
  try {
    dispatch({ type: "REQUEST_LOGIN" });
    const user = await apiService.login(loginPayload);
    dispatch({
      type: "LOGIN_SUCCESS",
      payload: { user },
    });
    return true;
  } catch (error) {
    dispatch({
      type: "LOGIN_ERROR",
      error: error.message || "Unable to sign in",
    });
    return false;
  }
}

export async function setupInitialAdmin(dispatch, setupPayload) {
  try {
    dispatch({ type: "REQUEST_LOGIN" });
    const user = await apiService.setupAdmin(setupPayload);
    dispatch({
      type: "LOGIN_SUCCESS",
      payload: { user },
    });
    return true;
  } catch (error) {
    dispatch({
      type: "LOGIN_ERROR",
      error: error.message || "Initial setup failed",
    });
    return false;
  }
}

export async function registerUser(dispatch, registerPayload) {
  try {
    dispatch({ type: "REQUEST_LOGIN" });
    const user = await apiService.register(registerPayload);
    dispatch({
      type: "LOGIN_SUCCESS",
      payload: { user },
    });
    return true;
  } catch (error) {
    dispatch({
      type: "LOGIN_ERROR",
      error: error.message || "Unable to create account",
    });
    return false;
  }
}

export function clearAuthError(dispatch) {
  dispatch({ type: "CLEAR_ERROR" });
}

export async function logout(dispatch) {
  await apiService.logout();
  dispatch({ type: "LOGOUT" });
}
