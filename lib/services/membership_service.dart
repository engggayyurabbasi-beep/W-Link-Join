import 'package:cloud_functions/cloud_functions.dart';

class MembershipStatus {
  const MembershipStatus({
    required this.planId,
    required this.isAdFree,
    required this.monthlyLimit,
    required this.subscriptionActive,
    required this.lifetimeAdFree,
    required this.subscriptionExpiresAt,
  });

  final String planId;
  final bool isAdFree;
  final int monthlyLimit;
  final bool subscriptionActive;
  final bool lifetimeAdFree;
  final int? subscriptionExpiresAt;

  bool get isUnlimited => monthlyLimit == -1;
  bool get adsEnabled => !isAdFree;

  factory MembershipStatus.fromMap(Map<String, dynamic> data) {
    return MembershipStatus(
      planId: data['planId'] as String? ?? 'free',
      isAdFree: data['isAdFree'] as bool? ?? false,
      monthlyLimit: (data['monthlyLimit'] as num?)?.toInt() ?? 2,
      subscriptionActive: data['subscriptionActive'] as bool? ?? false,
      lifetimeAdFree: data['lifetimeAdFree'] as bool? ?? false,
      subscriptionExpiresAt: (data['subscriptionExpiresAt'] as num?)?.toInt(),
    );
  }

  static const free = MembershipStatus(
    planId: 'free',
    isAdFree: false,
    monthlyLimit: 2,
    subscriptionActive: false,
    lifetimeAdFree: false,
    subscriptionExpiresAt: null,
  );
}

class MembershipService {
  static Future<MembershipStatus> getStatus() async {
    final callable = FirebaseFunctions.instanceFor(region: 'asia-south2')
        .httpsCallable('getMembershipStatus');

    final result = await callable.call();
    final data = Map<String, dynamic>.from(result.data as Map);

    if (data['success'] != true) {
      throw StateError('Could not verify membership status.');
    }

    return MembershipStatus.fromMap(data);
  }
}
