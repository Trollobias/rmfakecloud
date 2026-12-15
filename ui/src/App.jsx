import { BrowserRouter as Router, Route, Switch } from "react-router-dom";
import { ToastContainer } from "react-toastify";

import { AuthProvider } from "./common/useAuthContext";
import { ThemeProvider, useTheme } from "./common/useTheme";
import Role from "./common/Role";
import { PrivateRoute } from "./components/PrivateRoute";
import Navigationbar from "./components/Navigation";
import PasscodeResets from "./components/PasscodeResets";

import Login from "./pages/Login";
import Home from "./pages/Home";
import Connect from "./pages/Connect";
import Documents from "./pages/Documents";
import Integrations from "./pages/Integrations";
import Profile from "./pages/Profile";
import Admin from "./pages/Admin";
import ScreenShare from "./pages/ScreenShare";
import ExtensionWorkbenchPage from "./pages/Extension";
import NoMatch from "./pages/404";

import "react-toastify/dist/ReactToastify.css";
import "./App.scss";

import { pdfjs } from "react-pdf";
pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";

function AppShell() {
  const { theme } = useTheme();

  return (
    <>
      <AuthProvider>
        <Router>
          <div className="rm-app-shell">
            <Navigationbar />
            <PasscodeResets />
            <main className="rm-main-region">
              <Switch>
                <PrivateRoute exact path="/" component={Home} />
                <PrivateRoute path="/documents/:itemId?" component={Documents} />
                <PrivateRoute path="/connect" component={Connect} />
                <PrivateRoute path="/pair/app" component={Connect} />
                <PrivateRoute path="/pair" component={Connect} />
                <PrivateRoute path="/integrations" component={Integrations} />
                <PrivateRoute path="/profile" component={Profile} />
                <PrivateRoute path="/screenshare" component={ScreenShare} />
                <PrivateRoute path="/extension" component={ExtensionWorkbenchPage} />
                <PrivateRoute path="/admin" roles={[Role.Admin]} component={Admin} />

                <Route path="/login" component={Login} />
                <Route
                  path="/register"
                  render={() => <Login initialMode="register" />}
                />
                <Route component={NoMatch} />
              </Switch>
            </main>
          </div>
        </Router>
      </AuthProvider>
      <ToastContainer autoClose={2000} theme={theme} />
    </>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <AppShell />
    </ThemeProvider>
  );
}
