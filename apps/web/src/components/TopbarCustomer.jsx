import React, { useState, useRef, useEffect } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import './TopbarCustomer.css';
import { useAuth } from '../context/AuthContext';
import { useAuthModal } from '../context/AuthModalContext';
import { useCart } from '../context/CartContext';
import GeminiChatbotWidget from './GeminiChatbotWidget';

const navLinks = [
  { label: 'HOME', path: '/customer-home' },
  { label: 'ABOUT', path: '/about' },
  { label: 'ORDER', path: '/order' },
  { label: 'WEDDING', path: '/wedding' },
  { label: 'CORPORATE', path: '/corporate' },
  { label: 'BESPOKE', path: '/bespoke' },
];

export default function TopbarCustomer() {
  const location = useLocation();
  const navigate = useNavigate();
  const dropdownRef = useRef();
  const { user, isAuthenticated, logout } = useAuth();
  const { openLogin, openRegister } = useAuthModal();
  const { itemCount } = useCart();
  const [dropdownVisible, setDropdownVisible] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);

  const handleLogout = () => {
    logout();
    navigate('/customer-home');
  };

  const placeholderUrl = (import.meta.env.BASE_URL.replace(/\/$/, "") || '') + '/placeholder-profile.svg';

  const getProfilePictureUrl = () => {
    if (!user) return placeholderUrl;
    
    if (user.profile_picture_base64) {
      return `data:image/jpeg;base64,${user.profile_picture_base64}`;
    }
    if (user.profile_picture_data) {
      return `data:image/jpeg;base64,${user.profile_picture_data}`;
    }
    
    if (user.profile_picture_path) {
      if (user.profile_picture_path.startsWith('http')) {
        return user.profile_picture_path;
      }
    return `${user.profile_picture_path}`;
    }
    
    return placeholderUrl;
  };

  const getInitials = () => {
    const displayName = user?.name || user?.username || '';
    if (!displayName) return 'U';
    const parts = displayName.trim().split(/\s+/);
    const first = parts[0]?.[0] || '';
    const last = parts.length > 1 ? parts[parts.length - 1][0] : '';
    return (first + last).toUpperCase();
  };

  const handleProfileClick = (e) => {
    e.stopPropagation();
    setDropdownVisible(prev => !prev);
  };

  useEffect(() => {
    function handleClickOutside(event) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target)) {
        setDropdownVisible(false);
      }
    }

    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, []);

  useEffect(() => {
    const handleScroll = () => setScrolled(window.scrollY > 24);
    handleScroll();
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  return (
    <header className={`topbar-customer${scrolled ? ' scrolled' : ''}`}>
      <nav className="topbar-customer-nav">
        {/* Mobile Hamburger Menu Button */}
        <button 
          className="mobile-menu-toggle"
          onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
          aria-label="Toggle menu"
        >
          <span className={`hamburger ${mobileMenuOpen ? 'open' : ''}`}>
            <span></span>
            <span></span>
            <span></span>
          </span>
        </button>
        {/* Desktop Navigation - Left Links */}
        <div className="topbar-customer-links left desktop-only">
          {navLinks.slice(0, 3).map(link => (
            <Link
              key={link.label}
              to={link.path}
              className={`topbar-customer-link${location.pathname === link.path ? ' active' : ''}`}
            >
              {link.label}
            </Link>
          ))}
        </div>
        
        {/* Logo */}
        <div className="topbar-customer-logo-block">
          <img
            src="/Assets/Images/PenseeLogos/pensee-logo-with-name-vertical.png"
            alt="Pensee Logo Vertical"
            className="topbar-customer-logo"
          />
        </div>
        
        {/* Desktop Navigation - Right Links */}
        <div className="topbar-customer-links right desktop-only">
          {navLinks.slice(3, 6).map(link => (
            <Link
              key={link.label}
              to={link.path}
              className={`topbar-customer-link${location.pathname === link.path ? ' active' : ''}`}
            >
              {link.label}
            </Link>
          ))}
          {isAuthenticated && user?.source === 'customer' && (
            <div className="cart-icon-container">
              <Link
                to="/customer-cart"
                className={`topbar-customer-link cart-link${location.pathname === '/customer-cart' ? ' active' : ''}`}
                title="My Cart"
              >
                🛒
                {itemCount > 0 && (
                  <span className="cart-badge">{itemCount}</span>
                )}
              </Link>
            </div>
          )}
          {!isAuthenticated ? (
            <>
              <button
                className="topbar-customer-link"
                style={{ background: 'none', border: 'none', padding: '9px 16px', margin: 0, cursor: 'pointer' }}
                onClick={openRegister}
              >
                REGISTER
              </button>
              <button
                className="topbar-customer-link"
                style={{ background: 'none', border: 'none', padding: '9px 16px', margin: 0, cursor: 'pointer' }}
                onClick={openLogin}
              >
                LOG IN
              </button>
            </>
          ) : (
            <div
              className="customer-profile"
              ref={dropdownRef}
              onClick={handleProfileClick}
            >
              {user && (user.profile_picture_base64 || user.profile_picture_data || user.profile_picture_path) ? (
                <img
                  src={getProfilePictureUrl()}
                  alt="Profile"
                  className="customer-avatar"
                  onError={(e) => {
                    e.target.onerror = null;
                    e.target.src = placeholderUrl;
                  }}
                />
              ) : (
                <div className="customer-avatar-initials" aria-label="Profile">
                  {getInitials()}
                </div>
              )}
              {dropdownVisible && (
                <div className="customer-dropdown-menu">
                  {user.source === 'customer' && (
                    <>
                      <button onClick={(e) => { e.stopPropagation(); setDropdownVisible(false); navigate('/customer-user-details'); }}>My Account</button>
                      <button onClick={(e) => { e.stopPropagation(); setDropdownVisible(false); navigate('/customer-cart'); }}>My Purchase</button>
                    </>
                  )}
                  {user.source === 'employee' && (
                    <button onClick={(e) => { e.stopPropagation(); setDropdownVisible(false); navigate('/employee-dashboard'); }}>Employee Dashboard</button>
                  )}
                  <button onClick={(e) => { e.stopPropagation(); setDropdownVisible(false); handleLogout(); }} className="logout-btn">Logout</button>
                </div>
              )}
            </div>
          )}
        </div>
        
        {/* Mobile Navigation - Single Slide-out Menu */}
        <div className={`topbar-customer-mobile-menu ${mobileMenuOpen ? 'mobile-open' : ''}`}>
          {navLinks.map(link => (
            <Link
              key={link.label}
              to={link.path}
              className={`topbar-customer-link${location.pathname === link.path ? ' active' : ''}`}
              onClick={() => setMobileMenuOpen(false)}
            >
              {link.label}
            </Link>
          ))}
          {isAuthenticated && user?.source === 'customer' && (
            <Link
              to="/customer-cart"
              className={`topbar-customer-link cart-link${location.pathname === '/customer-cart' ? ' active' : ''}`}
              onClick={() => setMobileMenuOpen(false)}
            >
              🛒 My Cart
              {itemCount > 0 && (
                <span className="cart-badge">{itemCount}</span>
              )}
            </Link>
          )}
          {!isAuthenticated ? (
            <>
              <button
                className="topbar-customer-link"
                style={{ background: 'none', border: 'none', padding: '0.6rem 0.75rem', margin: 0, cursor: 'pointer', width: '100%', textAlign: 'left' }}
                onClick={() => { setMobileMenuOpen(false); openRegister(); }}
              >
                REGISTER
              </button>
              <button
                className="topbar-customer-link"
                style={{ background: 'none', border: 'none', padding: '0.6rem 0.75rem', margin: 0, cursor: 'pointer', width: '100%', textAlign: 'left' }}
                onClick={() => { setMobileMenuOpen(false); openLogin(); }}
              >
                LOG IN
              </button>
            </>
          ) : (
            <>
              <Link
                to="/customer-user-details"
                className="topbar-customer-link"
                onClick={() => setMobileMenuOpen(false)}
              >
                My Account
              </Link>
              <Link
                to="/customer-cart"
                className="topbar-customer-link"
                onClick={() => setMobileMenuOpen(false)}
              >
                My Purchase
              </Link>
              <button
                className="topbar-customer-link logout-btn"
                onClick={() => { setMobileMenuOpen(false); handleLogout(); }}
                style={{ background: 'none', border: 'none', padding: '0.5rem 0', margin: 0, cursor: 'pointer', width: '100%', textAlign: 'left' }}
              >
                Logout
              </button>
            </>
          )}
        </div>
      </nav>
      <GeminiChatbotWidget />
    </header>
  );
}