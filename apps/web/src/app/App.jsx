import "./App.css";
import "../styles/design-system.css";
import { lazy, Suspense } from "react";
import { BrowserRouter as Router, Routes, Route } from "react-router-dom";
import { AuthProvider } from "../context/AuthContext";
import { AuthModalProvider } from "../context/AuthModalContext";
import { ThemeProvider } from "../context/ThemeContext";
import { MobileNavProvider } from "../context/MobileNavContext";
import { NotificationProvider } from "../context/NotificationContext";
import { CartProvider } from "../context/CartContext";
import { ConfirmProvider } from "../context/ConfirmContext";
import AuthModal from "../components/AuthModal";

// Route-level code splitting: each page loads on demand instead of all being
// bundled into one initial JS payload. Keeps heavy, rarely-visited pages
// (report generation with xlsx/jspdf, barcode printing with bwip-js, employee
// dashboards) out of the bundle a customer downloads just to view the home page.
const Dashboard = lazy(() => import("../features/dashboard/Dashboard/Dashboard"));
const Overview = lazy(() => import("../features/dashboard/Dashboard/Overview"));
const Operations = lazy(() => import("../features/dashboard/Dashboard/Operations"));
const Supplier = lazy(() => import("../features/dashboard/Dashboard/Supplier"));
const Details = lazy(() => import("../features/dashboard/Dashboard/Details"));
const Login = lazy(() => import("../features/auth/Login/Login"));
const OrderDetails = lazy(() => import("../features/orders/OrderDetails/OrderDetails"));
const ProductDetails = lazy(() => import("../features/inventory/ProductDetails/ProductDetails"));
const Customers = lazy(() => import("../features/customers/Customers/Customers"));
const SupplierDetails = lazy(() => import("../features/suppliers/SupplierDetails/SupplierDetails"));
const SupplierForm = lazy(() => import("../features/suppliers/SupplierDetails/SupplierForm"));
const UserDetails = lazy(() => import("../features/accounts/UserDetails/UserDetails"));
const Inventory = lazy(() => import("../features/inventory/Inventory/Inventory"));
const Invoices = lazy(() => import("../features/invoices/Invoices/Invoices"));
const DeliveryTracking = lazy(() => import("../features/deliveries/DeliveryTracking/DeliveryTracking"));
const UserManagement = lazy(() => import("../features/accounts/UserManagement/UserManagement"));
const AccountManagement = lazy(() => import("../features/accounts/AccountManagement/AccountManagement"));
const Register = lazy(() => import("../features/auth/Register/Register"));
const OrderHistory = lazy(() => import("../features/orders/OrderHistory/OrderHistory"));
const OrderBoutique = lazy(() => import("../features/storefront/CustomerPOV/OrderBoutique"));
const CarloPreview = lazy(() => import("../features/storefront/CustomerPOV/CarloPreview"));
const CustomerHome = lazy(() => import("../features/storefront/CustomerPOV/CustomerHome"));
const CustomerPOV = lazy(() => import("../features/storefront/CustomerPOV/CustomerPOV"));
const CustomerCorporate = lazy(() => import("../features/storefront/CustomerCorporate/CustomerCorporate"));
const MobileChatbotEmbed = lazy(() => import("../features/chatbot/MobileChatbotEmbed/MobileChatbotEmbed"));

const ArchivedOrders = lazy(() => import('../features/orders/ArchivedOrders/ArchivedOrders'));
const ArchiveProducts = lazy(() => import('../features/inventory/ArchiveProducts/ArchiveProducts'));
const InventoryReport = lazy(() => import('../features/reports/InventoryReport/InventoryReport'));
const SalesReport = lazy(() => import('../features/reports/SalesReport/SalesReport'));
const BusinessReport = lazy(() => import('../features/reports/BusinessReport/BusinessReport'));

const ForgotPassword = lazy(() => import("../features/auth/ForgotPassword/ForgotPassword"));
const EmailVerify = lazy(() => import("../features/auth/EmailVerify/EmailVerify"));
const ResetPassword = lazy(() => import("../features/auth/ResetPassword/ResetPassword"));

const EricMarielPreview = lazy(() => import("../features/storefront/CustomerPOV/EricMarielPreview"));
const DanielPreview = lazy(() => import("../features/storefront/CustomerPOV/EricMarielPreview"));
const CustomerBespoke = lazy(() => import("../features/storefront/CustomerBespoke"));
const CustomerAboutUs = lazy(() => import("../features/storefront/CustomerAboutUs/CustomerAboutUs"));
const BundleDetails = lazy(() => import("../features/storefront/CustomerPOV/BundleDetails"));
const ShowcaseGallery = lazy(() => import("../features/showcase/ShowcaseGallery/ShowcaseGallery"));
const CustomerRegister = lazy(() => import("../features/storefront/CustomerPOV/CustomerRegister"));
const CustomerLogIn = lazy(() => import("../features/storefront/CustomerPOV/CustomerLogIn"));
const CustomerUserDetails = lazy(() => import("../features/storefront/CustomerPOV/CustomerUserDetails"));
const CustomerVerify = lazy(() => import("../features/storefront/CustomerPOV/CustomerVerify"));
const Forbidden403 = lazy(() => import("../features/system/Forbidden403"));
const CustomerCart = lazy(() => import("../features/storefront/CustomerPOV/CustomerCart"));
const CustomerCartWithOrders = lazy(() => import("../features/storefront/CustomerPOV/CustomerCartWithOrders"));
const CustomerOrders = lazy(() => import("../features/storefront/CustomerPOV/CustomerOrders"));
const OrderManagementDashboard = lazy(() => import("../features/orders/OrderManagement/OrderManagementDashboard"));
const UnauthorizedAccess = lazy(() => import("../features/system/UnauthorizedAccess"));
const NotFound404 = lazy(() => import("../features/system/NotFound404"));
const SecurityTest = lazy(() => import("../components/SecurityTest"));
const NotFoundTest = lazy(() => import("../components/NotFoundTest"));
const KhenTestDataGenerator = lazy(() => import("../components/KhenTestDataGenerator"));

function RouteFallback() {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", minHeight: "40vh" }}>
      Loading…
    </div>
  );
}

function App() {
  return (
    <ThemeProvider>
    <AuthProvider>
    <AuthModalProvider>
    <NotificationProvider>
    <CartProvider>
    <ConfirmProvider>
    <Router>
      <MobileNavProvider>
      <Suspense fallback={<RouteFallback />}>
      <AuthModal />
      <Routes>
        <Route path="/" element={<CustomerHome />} />
        <Route path="/employee-dashboard" element={<Overview />} />
        <Route path="/employee-dashboard/overview" element={<Overview />} />
        <Route path="/employee-dashboard/operations" element={<Operations />} />
        <Route path="/employee-dashboard/supplier" element={<Supplier />} />
        <Route path="/employee-dashboard/details" element={<Details />} />
        <Route path="/employee-dashboard/legacy" element={<Dashboard />} />
        <Route path="/login-employee-pensee" element={<Login />} />
        <Route path="/product-details" element={<ProductDetails />} />
        <Route path="/product-details/:sku" element={<ProductDetails />} />
        <Route path="/product/1" element={<CarloPreview />} />
        <Route path="/product/2" element={<EricMarielPreview />} />
        <Route path="/product/3" element={<DanielPreview />} />
        <Route path="/customer-home" element={<CustomerHome />} />

        <Route path="/archived-orders" element={<ArchivedOrders />} />
        <Route path="/customers" element={<Customers />} />
        <Route path="/supplier-details" element={<SupplierDetails />} />
        <Route path="/supplier-form" element={<SupplierForm />} />
        <Route path="/register" element={<Register />} />
        <Route path="/user-details" element={<UserDetails />} />
        <Route path="/inventory" element={<Inventory />} />
        <Route path="/invoices" element={<Invoices />} />
        <Route path="/delivery-tracking" element={<DeliveryTracking />} />
        <Route path="/archive-products" element={<ArchiveProducts />} />
        <Route path="/reports/inventory" element={<InventoryReport />} />
        <Route path="/reports/sales" element={<SalesReport />} />
        <Route path="/reports/business" element={<BusinessReport />} />
        <Route path="/user-management" element={<UserManagement />} />
        <Route path="/account-management" element={<AccountManagement />} />
        <Route path="/orders" element={<OrderDetails />} />
        <Route path="/orders/:orderId" element={<OrderDetails />} />
        <Route path="/order-history" element={<OrderHistory />} />
        <Route path="/wedding" element={<CustomerPOV />} />
        <Route path="/order" element={<OrderBoutique />} />
        <Route path="/corporate" element={<CustomerCorporate />} />

        <Route path="/forgot-password" element={<ForgotPassword />} />
        <Route path="/verify" element={<EmailVerify />} />
        <Route path="/reset-password" element={<ResetPassword />} />
        {/* Add more routes as needed */}

        <Route path="/bespoke" element={<CustomerBespoke />} />
        <Route path="/about" element={<CustomerAboutUs />} />
        <Route path="/mobile-chatbot" element={<MobileChatbotEmbed />} />
        <Route path="/showcase/:id" element={<BundleDetails />} />
        <Route path="/showcase-gallery" element={<ShowcaseGallery />} />
        <Route path="/customer-register" element={<CustomerRegister />} />
        <Route path="/customer-login" element={<CustomerLogIn />} />
        <Route path="/customer-user-details" element={<CustomerUserDetails />} />
        <Route path="/customer/verify" element={<CustomerVerify />} />
        <Route path="/customer-cart" element={<CustomerCartWithOrders />} />
        <Route path="/customer-cart-old" element={<CustomerCart />} />
        <Route path="/customer-orders" element={<CustomerOrders />} />
        <Route path="/order-management" element={<OrderManagementDashboard />} />
        <Route path="/unauthorized" element={<UnauthorizedAccess />} />
        <Route path="/404" element={<NotFound404 />} />
        <Route path="/security-test" element={<SecurityTest />} />
        <Route path="/404-test" element={<NotFoundTest />} />
        <Route path="/khen-test" element={<KhenTestDataGenerator />} />
        <Route path="/403" element={<Forbidden403 />} />

        {/* Catch-all route for 404 - must be last */}
        <Route path="*" element={<NotFound404 />} />

      </Routes>
      </Suspense>
      </MobileNavProvider>
    </Router>
    </ConfirmProvider>
    </CartProvider>
    </NotificationProvider>
    </AuthModalProvider>
    </AuthProvider>
    </ThemeProvider>
  );
}

export default App;
