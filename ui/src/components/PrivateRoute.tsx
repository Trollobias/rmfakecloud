import React from "react";
import { Route, Redirect, RouteComponentProps } from "react-router-dom";
import { logout } from "../common/actions";
import { useAuthState } from "../common/useAuthContext";
import { CardSkeleton } from "./SkeletonBlock";

type RouteProp = {
  component: React.ComponentType<RouteComponentProps>;
  roles?: string[];
  exact?: boolean;
  path: string;
};

export const PrivateRoute = ({
  component: Component,
  roles,
  ...rest
}: RouteProp) => {
  const {
    state: { user, initializing },
    dispatch,
  } = useAuthState();

  return (
    <Route
      {...rest}
      render={(props) => {
        if (initializing) {
          return (
            <div className="rm-page">
              <CardSkeleton lines={3} />
            </div>
          );
        }

        if (!user) {
          return (
            <Redirect
              to={{ pathname: "/login", state: { from: props.location } }}
            />
          );
        }

        if (roles && (!user.Roles || roles.indexOf(user.Roles[0]) === -1)) {
          logout(dispatch);
          return <Redirect to={{ pathname: "/login" }} />;
        }

        return <Component {...props} />;
      }}
    />
  );
};
