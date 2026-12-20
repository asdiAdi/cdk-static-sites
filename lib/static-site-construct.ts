import * as cdk from "aws-cdk-lib";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as cloudfront_origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as route53_targets from "aws-cdk-lib/aws-route53-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ssm from "aws-cdk-lib/aws-ssm";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as custom from "aws-cdk-lib/custom-resources";
import { Construct } from "constructs";

export const GITHUB_OWNER = "asdiAdi";
export const GITHUB_OWNER_ID = 80302904;
export const GITHUB_OIDC_PROVIDER_URL = "token.actions.githubusercontent.com";
export const GITHUB_OIDC_AUDIENCE = "sts.amazonaws.com";
export const GITHUB_GIT_REF = "refs/heads/main";
export const GITHUB_DEPLOY_MANAGED_POLICY_ARN =
  "arn:aws:iam::882357180990:policy/github-s3-cloudfront";
export const GITHUB_OIDC_PROVIDER_ARN =
  "arn:aws:iam::882357180990:oidc-provider/token.actions.githubusercontent.com";
export const SITE_SECRETS_TABLE_ARN =
  "arn:aws:dynamodb:us-east-1:882357180990:table/gh_site_secrets";
export const SITE_SECRETS_AWS_REGION = "us-east-1";
export const DEFAULT_CERTIFICATE_PARAMETER_PREFIX =
  "/external-dns/certifications";

export type GithubOwnerProps =
  | { githubOwner?: undefined; githubOwnerId?: undefined }
  | { githubOwner: string; githubOwnerId: number };

export type GithubRepoProps =
  | { githubRepoName?: undefined; githubRepoId?: undefined }
  | { githubRepoName: string; githubRepoId: number };

interface StaticSiteBaseProps {
  subDomain: string;
  secondLevelDomain: string;
}

type StaticSiteCommonProps = StaticSiteBaseProps &
  GithubOwnerProps &
  GithubRepoProps;

export type StaticSiteConstructProps =
  | (StaticSiteCommonProps & {
      /**
       * Manage DNS in Route53: look up the hosted zone, create the certificate
       * with DNS validation, and create A/AAAA alias records.
       */
      externalDns?: false;
      parameterPrefix?: never;
    })
  | (StaticSiteCommonProps & {
      /**
       * Authoritative DNS is managed outside Route53. Skips hosted zone
       * lookup and alias records; the certificate uses manual DNS validation
       * and its ARN is stored in SSM Parameter Store.
       */
      externalDns: true;
      /**
       * SSM Parameter Store prefix under which the certificate ARN is saved.
       *
       * @default "/external-dns/certifications"
       */
      parameterPrefix?: string;
    });

export class StaticSiteConstruct extends Construct {
  public readonly bucket: s3.Bucket;
  public readonly distribution: cloudfront.Distribution;
  public readonly certificate: acm.Certificate;
  public readonly deployRole?: iam.Role;

  constructor(scope: Construct, id: string, props: StaticSiteConstructProps) {
    super(scope, id);

    const domainName = `${props.subDomain}.${props.secondLevelDomain}`;
    const constructId = `${props.subDomain}-${props.secondLevelDomain}`;
    new cdk.CfnOutput(this, "DomainName", { value: "https://" + domainName });

    let hostedZone: route53.IHostedZone | undefined;
    let certificate: acm.Certificate;

    if (props.externalDns) {
      certificate = new acm.Certificate(this, `${constructId}-Certificate`, {
        domainName: domainName,
        validation: acm.CertificateValidation.fromDns(),
      });
      const parameterPrefix =
        props.parameterPrefix ?? DEFAULT_CERTIFICATE_PARAMETER_PREFIX;
      new ssm.StringParameter(this, `${constructId}-CertificateArnParameter`, {
        parameterName: `${parameterPrefix}/${domainName}`,
        description: `ACM certificate ARN for ${domainName}`,
        stringValue: certificate.certificateArn,
        tier: ssm.ParameterTier.STANDARD,
      });
    } else {
      hostedZone = route53.HostedZone.fromLookup(
        this,
        `${constructId}-HostedZone`,
        { domainName: props.secondLevelDomain },
      );

      certificate = new acm.Certificate(this, `${constructId}-Certificate`, {
        domainName: domainName,
        validation: acm.CertificateValidation.fromDns(hostedZone),
      });
    }
    this.certificate = certificate;
    new cdk.CfnOutput(this, "Certificate", {
      value: this.certificate.certificateArn,
    });

    this.bucket = new s3.Bucket(this, `${constructId}-Bucket`, {
      bucketName: domainName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    new cdk.CfnOutput(this, "Bucket", { value: this.bucket.bucketName });

    this.distribution = new cloudfront.Distribution(
      this,
      `${constructId}-Distribution`,
      {
        comment: `CDN for ${domainName}`,
        defaultBehavior: {
          origin: cloudfront_origins.S3BucketOrigin.withOriginAccessControl(
            this.bucket,
            {},
          ),
          compress: true,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
          viewerProtocolPolicy:
            cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        },
        defaultRootObject: "index.html",
        domainNames: [domainName],
        certificate: this.certificate,
        priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
        httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
        minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      },
    );
    new cdk.CfnOutput(this, "Distribution", {
      value: this.distribution.distributionId,
    });
    new cdk.CfnOutput(this, "DistributionDomainName", {
      value: this.distribution.distributionDomainName,
    });

    if (hostedZone) {
      const alias = new route53_targets.CloudFrontTarget(this.distribution);
      const aRecord = new route53.ARecord(this, `${constructId}-ARecord`, {
        zone: hostedZone,
        target: route53.RecordTarget.fromAlias(alias),
        recordName: props.subDomain,
      });
      new cdk.CfnOutput(this, "Arecord", {
        value: aRecord.domainName,
      });

      const aaaaRecord = new route53.AaaaRecord(
        this,
        `${constructId}-AaaaRecord`,
        {
          zone: hostedZone,
          target: route53.RecordTarget.fromAlias(alias),
          recordName: props.subDomain,
        },
      );
      new cdk.CfnOutput(this, "AaaaRecord", {
        value: aaaaRecord.domainName,
      });
    }

    this.deployRole = this.createGithubDeployRole(
      constructId,
      domainName,
      props.githubOwner ?? GITHUB_OWNER,
      props.githubRepoName ?? props.subDomain,
      props.githubOwnerId ?? GITHUB_OWNER_ID,
      props.githubRepoId,
    );

    if (this.deployRole) {
      this.registerSiteSecrets(constructId, domainName, this.deployRole);
    }
  }

  private registerSiteSecrets(
    constructId: string,
    domainName: string,
    deployRole: iam.Role,
  ): void {
    const table = dynamodb.Table.fromTableArn(
      this,
      `${constructId}-SiteSecretsTable`,
      SITE_SECRETS_TABLE_ARN,
    );

    const putItemParameters = {
      TableName: table.tableName,
      Item: {
        pk: { S: domainName },
        AWS_REGION: { S: SITE_SECRETS_AWS_REGION },
        AWS_ROLE_TO_ASSUME: { S: deployRole.roleArn },
        CLOUDFRONT_DISTRIBUTION_ID: { S: this.distribution.distributionId },
        S3_BUCKET: { S: this.bucket.bucketName },
      },
    };

    new custom.AwsCustomResource(this, `${constructId}-SiteSecrets`, {
      onCreate: {
        service: "DynamoDB",
        action: "putItem",
        parameters: putItemParameters,
        physicalResourceId: custom.PhysicalResourceId.of(domainName),
      },
      onUpdate: {
        service: "DynamoDB",
        action: "putItem",
        parameters: putItemParameters,
        physicalResourceId: custom.PhysicalResourceId.of(domainName),
      },
      onDelete: {
        service: "DynamoDB",
        action: "deleteItem",
        parameters: {
          TableName: table.tableName,
          Key: { pk: { S: domainName } },
        },
      },
      policy: custom.AwsCustomResourcePolicy.fromSdkCalls({
        resources: [table.tableArn],
      }),
    });
  }

  private createGithubDeployRole(
    constructId: string,
    domainName: string,
    owner: string,
    repoName: string,
    ownerId: number,
    repoId?: number,
  ): iam.Role | undefined {
    if (!repoId) {
      cdk.Annotations.of(this).addWarning(
        `Skipping GitHub deploy Role for ${domainName}: githubRepoName/githubRepoId not provided for repo "${owner}/${repoName}".`,
      );
      return undefined;
    }

    const oidcProviderArn = GITHUB_OIDC_PROVIDER_ARN;

    const sub = `repo:${owner}@${ownerId}/${repoName}@${repoId}:ref:${GITHUB_GIT_REF}`;

    const roleName = `github-deploy-${constructId
      .toLowerCase()
      .replace(/\./g, "-")
      .replace(/[^a-z0-9+=,.@_-]/g, "-")}`.slice(0, 64);

    const role = new iam.Role(this, `${constructId}-GithubDeployRole`, {
      roleName,
      description: `GitHub Actions deploy role for ${domainName} (${owner}/${repoName})`,
      assumedBy: new iam.FederatedPrincipal(
        oidcProviderArn,
        {
          StringEquals: {
            [`${GITHUB_OIDC_PROVIDER_URL}:aud`]: GITHUB_OIDC_AUDIENCE,
          },
          StringLike: {
            [`${GITHUB_OIDC_PROVIDER_URL}:sub`]: sub,
          },
        },
        "sts:AssumeRoleWithWebIdentity",
      ),
      managedPolicies: [
        iam.ManagedPolicy.fromManagedPolicyArn(
          this,
          `${constructId}-GithubDeployPolicy`,
          GITHUB_DEPLOY_MANAGED_POLICY_ARN,
        ),
      ],
    });
    new cdk.CfnOutput(this, "RoleToAssume", {
      description: "AWS_ROLE_TO_ASSUME",
      value: role.roleArn,
    });
    return role;
  }
}
