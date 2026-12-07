import 'dart:math';

import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:shared_preferences/shared_preferences.dart';

class FirebaseAuthService {
  FirebaseAuthService._();

  static final FirebaseAuth _auth = FirebaseAuth.instance;

  static final FirebaseFunctions _functions = FirebaseFunctions.instanceFor(
    region: 'asia-south2',
  );

  static const String _sessionKey = 'w_link_join_device_session_v1';

  static User? get currentUser => _auth.currentUser;

  static Stream<User?> get authStateChanges => _auth.authStateChanges();

  static String? get currentUid => _auth.currentUser?.uid;

  static bool get isGuest => _auth.currentUser?.isAnonymous ?? true;

  static bool get isEmailVerified => _auth.currentUser?.emailVerified ?? false;

  static String? get currentEmail => _auth.currentUser?.email;

  static Future<User> ensureGuestSignIn() async {
    final existingUser = _auth.currentUser;

    if (existingUser != null) {
      return existingUser;
    }

    final credential = await _auth.signInAnonymously();
    final user = credential.user;

    if (user == null) {
      throw StateError('Firebase guest sign-in returned no user.');
    }

    return user;
  }

  static Future<String> _getOrCreateDeviceSessionId() async {
    final preferences = await SharedPreferences.getInstance();
    final existingId = preferences.getString(_sessionKey);

    if (existingId != null &&
        RegExp(r'^[A-Za-z0-9_-]{40,128}$').hasMatch(existingId)) {
      return existingId;
    }

    final random = Random.secure();
    final bytes = List<int>.generate(32, (_) => random.nextInt(256));
    final sessionId = bytes
        .map((byte) => byte.toRadixString(16).padLeft(2, '0'))
        .join();

    await preferences.setString(_sessionKey, sessionId);
    return sessionId;
  }

  /// Registers this installation as the active device for a verified email.
  static Future<void> registerCurrentDeviceSession() async {
    var user = _auth.currentUser;

    if (user == null || user.isAnonymous) {
      throw StateError('Please sign in with your email account first.');
    }

    await user.reload();
    user = _auth.currentUser;

    if (user == null || !user.emailVerified) {
      throw StateError('Please verify your email before continuing.');
    }

    final sessionId = await _getOrCreateDeviceSessionId();

    final callable = _functions.httpsCallable('registerDeviceSession');
    await callable.call(<String, dynamic>{'sessionId': sessionId});

    await user.getIdToken(true);
  }

  /// Links an existing guest account to an email without changing its UID.
  static Future<User> registerWithEmail({
    required String displayName,
    required String email,
    required String password,
  }) async {
    final normalizedName = displayName.trim();
    final normalizedEmail = email.trim().toLowerCase();

    if (normalizedName.isEmpty) {
      throw ArgumentError('Please enter your full name.');
    }

    final credential = EmailAuthProvider.credential(
      email: normalizedEmail,
      password: password,
    );

    final existingUser = _auth.currentUser;
    final UserCredential result;

    if (existingUser != null && existingUser.isAnonymous) {
      result = await existingUser.linkWithCredential(credential);
    } else if (existingUser == null) {
      result = await _auth.createUserWithEmailAndPassword(
        email: normalizedEmail,
        password: password,
      );
    } else {
      throw StateError('This account is already registered.');
    }

    final user = result.user;
    if (user == null) {
      throw StateError('Email registration returned no user.');
    }

    await user.updateDisplayName(normalizedName);
    await user.reload();

    final updatedUser = _auth.currentUser;
    if (updatedUser == null) {
      throw StateError('Could not reload the registered account.');
    }

    await updatedUser.sendEmailVerification();
    return updatedUser;
  }

  static Future<User> signInWithEmail({
    required String email,
    required String password,
  }) async {
    final credential = await _auth.signInWithEmailAndPassword(
      email: email.trim().toLowerCase(),
      password: password,
    );

    final user = credential.user;
    if (user == null) {
      throw StateError('Email login returned no user.');
    }

    return user;
  }

  static Future<void> sendPasswordReset(String email) async {
    await _auth.sendPasswordResetEmail(email: email.trim().toLowerCase());
  }

  static Future<void> resendEmailVerification() async {
    final user = _auth.currentUser;
    if (user == null || user.isAnonymous) {
      throw StateError('Please sign in with an email account first.');
    }

    await user.sendEmailVerification();
  }

  static Future<bool> reloadCurrentUser() async {
    final user = _auth.currentUser;
    if (user == null) return false;

    await user.reload();
    final refreshedUser = _auth.currentUser;
    if (refreshedUser == null) return false;

    await refreshedUser.getIdToken(true);
    return refreshedUser.emailVerified;
  }

  static Future<void> signOut() async {
    await _auth.signOut();
  }
}
