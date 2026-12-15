/* eslint-disable no-undef */
import { useState, useEffect } from "react";
import api from "../../../lib/api";

import { useNavigate } from "react-router-dom";
import "./ResetPassword.css";

function ResetPassword() {
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [showSuccessModal, setShowSuccessModal] = useState(false);
  const [passwordRequirements, setPasswordRequirements] = useState({
    length: false,
    uppercase: false,
    lowercase: false,
    number: false,
    symbol: false,
  });
  const navigate = useNavigate();
  const email = localStorage.getItem("reset_email");
  const code = localStorage.getItem("reset_code"); // Retrieve the verified code

  useEffect(() => {
    // Redirect if no email is stored
    if (!email) {
      navigate("/forgot-password");
    }
  }, [email, navigate]);

  const validatePassword = (password) => {
    const requirements = {
      length: password.length >= 8,
      uppercase: /[A-Z]/.test(password),
      lowercase: /[a-z]/.test(password),
      number: /[0-9]/.test(password),
      symbol: /[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]/.test(password),
    };
    setPasswordRequirements(requirements);
    return Object.values(requirements).every(Boolean);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setMessage("");
    setError("");

    if (!newPassword || !confirmPassword) {
      return setError("Please fill in all fields.");
    }
    if (newPassword !== confirmPassword) {
      return setError("Passwords do not match.");
    }
    if (!validatePassword(newPassword)) {
      return setError("Password does not meet requirements.");
    }

    setLoading(true);
    try {
      if (!code) {
        setError(
          "Verification code is missing. Please restart the reset process.",
        );
        setLoading(false);
        return;
      }
      await api.post("/api/auth/reset-password", {
        email,
        code,
        newPassword,
      });

      // Show success modal immediately
      setShowSuccessModal(true);
      setMessage("Password reset successful! Redirecting...");
      console.log("Success modal triggered, redirecting in 3 seconds...");

      // Clean up and redirect after 3 seconds
      setTimeout(() => {
        localStorage.removeItem("reset_email");
        localStorage.removeItem("reset_code");
        navigate("/customer-login");
      }, 3000);
    } catch (err) {
      setError(err.response?.data?.message || "Something went wrong.");
    } finally {
      setLoading(false);
    }
  };

  const handlePasswordChange = (e) => {
    const password = e.target.value;
    setNewPassword(password);
    validatePassword(password);
  };

  return (
    <div className="reset-container">
      <div className="background-image" />

      <div className="content-wrapper">
        <div className="left-section">
          <h1>Wrap N' Track</h1>
          <img
            src="/Assets/Images/PenseeLogos/pensee-name-only.png"
            alt="Logo"
            className="brand-logo"
          />
        </div>

        <div className="right-section">
          <h3>Reset Password</h3>
          {message && <div className="success-message">{message}</div>}
          {error && <div className="error-message">{error}</div>}
          <form onSubmit={handleSubmit}>
            <div className="input-container">
              <label>New Password:</label>
              <input
                type="password"
                value={newPassword}
                onChange={handlePasswordChange}
                placeholder="Enter new password"
                required
              />
              <div className="password-requirements">
                <p>Password must contain:</p>
                <ul>
                  <li
                    className={
                      passwordRequirements.length ? "valid" : "invalid"
                    }
                  >
                    At least 8 characters
                  </li>
                  <li
                    className={
                      passwordRequirements.uppercase ? "valid" : "invalid"
                    }
                  >
                    At least 1 uppercase letter
                  </li>
                  <li
                    className={
                      passwordRequirements.lowercase ? "valid" : "invalid"
                    }
                  >
                    At least 1 lowercase letter
                  </li>
                  <li
                    className={
                      passwordRequirements.number ? "valid" : "invalid"
                    }
                  >
                    At least 1 number
                  </li>
                  <li
                    className={
                      passwordRequirements.symbol ? "valid" : "invalid"
                    }
                  >
                    At least 1 symbol
                  </li>
                </ul>
              </div>
            </div>
            <div className="input-container">
              <label>Confirm New Password:</label>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Confirm new password"
                required
              />
            </div>
            <button type="submit" className="submit-button" disabled={loading}>
              {loading ? "Resetting..." : "Reset Password"}
            </button>
          </form>
        </div>
      </div>

      {/* Success Modal */}
      {showSuccessModal && (
        <div className="success-modal-overlay">
          <div className="success-modal-content">
            <div className="success-icon">✓</div>
            <h2>Password Reset Successful!</h2>
            <p>Your password has been successfully changed.</p>
            <p className="redirect-message">Redirecting to login page...</p>
          </div>
        </div>
      )}
    </div>
  );
}

export default ResetPassword;
