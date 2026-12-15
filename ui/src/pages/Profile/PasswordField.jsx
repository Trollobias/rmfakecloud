import React, { useState, useRef, useEffect } from "react";
import { Form, InputGroup, Button } from "react-bootstrap";
import { BsEye, BsEyeSlash } from "react-icons/bs";

function PasswordField(props) {
  const [inputType, setInputType] = useState("password");
  const [inputCursorPosition, setInputCursorPosition] = useState(null);
  const inputEl = useRef(null);

  function showHide(e) {
    e.preventDefault();
    e.stopPropagation();
    setInputType((prev) => (prev === "text" ? "password" : "text"));
    inputEl.current?.focus();
  }

  useEffect(() => {
    if (inputEl.current && typeof inputCursorPosition === "number") {
      try {
        inputEl.current.selectionStart = inputCursorPosition;
      } catch {
        // ignore selection range errors
      }
    }
  }, [inputType, inputCursorPosition]);

  function handleBlur(e) {
    setInputCursorPosition(e.target.selectionStart);
    if (props.onBlur) {
      props.onBlur(e);
    }
  }

  const isVisible = inputType === "text";

  return (
    <InputGroup>
      <Form.Control
        {...props}
        type={inputType}
        ref={inputEl}
        onBlur={handleBlur}
        autoComplete="new-password"
      />
      <Button
        type="button"
        variant="outline-secondary"
        onClick={showHide}
        aria-label={isVisible ? "Hide password" : "Show password"}
        aria-pressed={isVisible}
      >
        {isVisible ? <BsEyeSlash aria-hidden="true" /> : <BsEye aria-hidden="true" />}
      </Button>
    </InputGroup>
  );
}

export default PasswordField;
